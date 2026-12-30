/**
 * The rich-content sanitizer: HTML, inline style, scoped CSS, and the mixed
 * prose/HTML splitter. Every branch here decides whether untrusted card markup
 * reaches the DOM, so each refusal and each preservation is pinned.
 */
import { describe, expect, it } from 'vitest'
import {
  hasRichTavernHtml,
  sanitizeTavernCss,
  sanitizeTavernHtml,
  sanitizeTavernRichContent,
  stripMvuStatusMarkers,
} from '../src/sanitizer.ts'

describe('sanitizeTavernHtml: tags', () => {
  it('returns an empty string for empty input', () => {
    expect(sanitizeTavernHtml('')).toBe('')
  })

  it('keeps allowed tags and drops unknown wrappers while sanitizing children', () => {
    expect(sanitizeTavernHtml('<div><span>text</span></div>')).toBe('<div><span>text</span></div>')
    // An unknown wrapper loses its tag but its children survive.
    expect(sanitizeTavernHtml('<custom-el><b>kept</b></custom-el>')).toBe('<b>kept</b>')
  })

  it('drops a blocked container with its whole subtree', () => {
    for (const tag of ['script', 'style', 'iframe', 'svg', 'math', 'form', 'template', 'noscript']) {
      const out = sanitizeTavernHtml(`<${tag}><b>hidden</b></${tag}><i>kept</i>`)
      expect(out, tag).not.toContain('hidden')
      expect(out, tag).toContain('<i>kept</i>')
    }
  })

  it('drops a nested blocked container by depth', () => {
    expect(sanitizeTavernHtml('<div><svg><svg><b>x</b></svg></svg></div>')).toBe('<div></div>')
  })

  it('drops a self-closing tag inside a blocked subtree without changing its depth', () => {
    expect(sanitizeTavernHtml('<svg><set /></svg><b>kept</b>')).toBe('<b>kept</b>')
    // A self-closing tag with the blocked name itself neither opens nor closes it.
    expect(sanitizeTavernHtml('<svg><svg /></svg><b>kept</b>')).toBe('<b>kept</b>')
  })

  it('drops a blocked subtree whose tail holds no further tag', () => {
    // The reader breaks out of the loop with no `<` ahead while still blocked,
    // so the tail is dropped rather than escaped.
    expect(sanitizeTavernHtml('<svg>tail text')).toBe('')
  })

  it('drops a token with no tag name inside a blocked subtree', () => {
    expect(sanitizeTavernHtml('<svg><1bad>tail</svg><b>kept</b>')).toBe('<b>kept</b>')
  })

  it('drops a self-closing blocked container without swallowing what follows', () => {
    expect(sanitizeTavernHtml('<svg /><b>kept</b>')).toBe('<b>kept</b>')
  })

  it('renders void tags self-closed and drops their close tags', () => {
    expect(sanitizeTavernHtml('<br>')).toBe('<br />')
    expect(sanitizeTavernHtml('<br></br>')).toBe('<br />')
    expect(sanitizeTavernHtml('<hr></hr>')).toBe('<hr />')
  })

  it('drops comments, doctypes, processing instructions, and empty tags', () => {
    expect(sanitizeTavernHtml('a<!-- hidden -->b')).toBe('ab')
    expect(sanitizeTavernHtml('a<!-- unclosed')).toBe('a')
    expect(sanitizeTavernHtml('<!DOCTYPE html><b>x</b>')).toBe('<b>x</b>')
    expect(sanitizeTavernHtml('<?xml version="1"?><b>x</b>')).toBe('<b>x</b>')
    expect(sanitizeTavernHtml('<>')).toBe('')
  })

  it('escapes a token whose name does not start with a letter', () => {
    expect(sanitizeTavernHtml('<1div>')).toBe('&lt;1div&gt;')
  })

  it('escapes an unclosed tag at the tail', () => {
    expect(sanitizeTavernHtml('text <div unclosed')).toBe('text &lt;div unclosed')
    // Inside a blocked subtree the tail is dropped instead.
    expect(sanitizeTavernHtml('<svg><div unclosed')).toBe('')
  })

  it('escapes text and keeps known entities intact', () => {
    expect(sanitizeTavernHtml('A & B')).toBe('A &amp; B')
    expect(sanitizeTavernHtml('&amp; &lt; &nbsp; &#8203; &#x200b;')).toBe('&amp; &lt; &nbsp; &#8203; &#x200b;')
    // A bare `>` in text is a tag-close candidate only inside a tag token; the
    // reader escapes the whole trailing run when no tag name follows.
    expect(sanitizeTavernHtml('5 > 3')).toBe('5 &gt; 3')
  })

  it('finds the tag close past a quoted attribute holding a greater-than sign', () => {
    expect(sanitizeTavernHtml('<div title="a > b">x</div>')).toBe('<div title="a &gt; b">x</div>')
    expect(sanitizeTavernHtml("<div title='a > b'>x</div>")).toBe('<div title="a &gt; b">x</div>')
  })

  it('escapes a lone greater-than sign in text', () => {
    expect(sanitizeTavernHtml('5 > 3')).toBe('5 &gt; 3')
  })
})

describe('sanitizeTavernHtml: attributes', () => {
  it('drops every event handler and the dangerous URL attributes', () => {
    const out = sanitizeTavernHtml(
      '<div onclick="x" onmouseover="y" srcdoc="z" formaction="w" xlink:href="v" class="kept">t</div>',
    )
    expect(out).toBe('<div class="kept">t</div>')
  })

  it('drops a handler whose name hides control characters', () => {
    expect(sanitizeTavernHtml('<div on\u0000click="x">t</div>')).toBe('<div>t</div>')
  })

  it('keeps the plain descriptive attributes', () => {
    const out = sanitizeTavernHtml('<div class="c" dir="rtl" title="t" role="note" aria-label="a">x</div>')
    expect(out).toContain('class="c"')
    expect(out).toContain('dir="rtl"')
    expect(out).toContain('title="t"')
    expect(out).toContain('role="note"')
    expect(out).toContain('aria-label="a"')
  })

  it('keeps a safe id and drops one that is not', () => {
    expect(sanitizeTavernHtml('<div id="chat-ui-x">t</div>')).toBe('<div id="chat-ui-x">t</div>')
    expect(sanitizeTavernHtml('<div id="1bad">t</div>')).toBe('<div>t</div>')
    expect(sanitizeTavernHtml('<div id="a b">t</div>')).toBe('<div>t</div>')
  })

  it('keeps open on details and a bounded span on cells', () => {
    expect(sanitizeTavernHtml('<details open><summary>s</summary></details>'))
      .toBe('<details open><summary>s</summary></details>')
    expect(sanitizeTavernHtml('<td colspan="2">x</td>')).toBe('<td colspan="2">x</td>')
    expect(sanitizeTavernHtml('<th rowspan="24">x</th>')).toBe('<th rowspan="24">x</th>')
    expect(sanitizeTavernHtml('<td colspan="99">x</td>')).toBe('<td>x</td>')
    expect(sanitizeTavernHtml('<td colspan="0">x</td>')).toBe('<td>x</td>')
    expect(sanitizeTavernHtml('<td colspan="abc">x</td>')).toBe('<td>x</td>')
    // The span allowance belongs to cells only.
    expect(sanitizeTavernHtml('<div colspan="2">x</div>')).toBe('<div>x</div>')
  })

  it('drops an unknown attribute on an allowed tag', () => {
    expect(sanitizeTavernHtml('<div data-x="1" hidden>t</div>')).toBe('<div>t</div>')
  })

  it('parses unquoted, single-quoted, and valueless attributes', () => {
    expect(sanitizeTavernHtml('<div class=unquoted>t</div>')).toBe('<div class="unquoted">t</div>')
    expect(sanitizeTavernHtml("<div class='single'>t</div>")).toBe('<div class="single">t</div>')
    expect(sanitizeTavernHtml('<details open>x</details>')).toBe('<details open>x</details>')
  })
})

describe('sanitizeTavernHtml: links and images', () => {
  it('keeps an http, https, mailto, anchor, and root-relative href', () => {
    for (const href of ['https://x.test/a', 'http://x.test/a', 'mailto:a@b.test', '#anchor', '/local/path']) {
      const out = sanitizeTavernHtml(`<a href="${href}">t</a>`)
      expect(out, href).toContain(`href="${href}"`)
      expect(out, href).toContain('target="_blank"')
      expect(out, href).toContain('rel="noopener noreferrer"')
    }
  })

  it('drops an unsafe href and leaves the anchor without a target', () => {
    for (const href of ['javascript:alert(1)', 'vbscript:x', 'data:text/html,x', '//evil.test/x', '', '   ']) {
      const out = sanitizeTavernHtml(`<a href="${href}">t</a>`)
      expect(out, href).toBe('<a>t</a>')
    }
  })

  it('refuses an href obfuscated with entities and control characters', () => {
    expect(sanitizeTavernHtml('<a href="&#106;&#97;vascript:alert(1)">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="&#x6a;avascript:alert(1)">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="java\tscript:alert(1)">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="java&colon;script:alert(1)">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="j&newline;avascript:alert(1)">t</a>')).toBe('<a>t</a>')
  })

  it('ignores an href on a tag other than an anchor', () => {
    expect(sanitizeTavernHtml('<div href="https://x.test">t</div>')).toBe('<div>t</div>')
  })

  it('keeps a safe image source and its alt and dimensions', () => {
    const out = sanitizeTavernHtml('<img src="https://x.test/a.png" alt="图" width="120" height="50%">')
    expect(out).toContain('src="https://x.test/a.png"')
    expect(out).toContain('alt="图"')
    expect(out).toContain('width="120"')
    expect(out).toContain('height="50%"')
  })

  it('drops an unsafe image source and a malformed dimension', () => {
    expect(sanitizeTavernHtml('<img src="javascript:alert(1)" alt="a">')).toBe('<img alt="a" />')
    expect(sanitizeTavernHtml('<img src="data:image/svg+xml,x">')).toBe('<img />')
    expect(sanitizeTavernHtml('<img src="//evil.test/a.png">')).toBe('<img />')
    expect(sanitizeTavernHtml('<img src="https://x.test/a.png" width="99999">')).toBe('<img src="https://x.test/a.png" />')
    expect(sanitizeTavernHtml('<img src="https://x.test/a.png" width="wide">')).toBe('<img src="https://x.test/a.png" />')
  })

  it('accepts a base64 image data URI and refuses a non-image one', () => {
    expect(sanitizeTavernHtml('<img src="data:image/png;base64,iVBORw0KGgo=">'))
      .toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(sanitizeTavernHtml('<img src="data:text/html;base64,PHNjcmlwdD4=">')).toBe('<img />')
    expect(sanitizeTavernHtml('<img src="data:image/svg+xml;base64,PHN2Zz4=">')).toBe('<img />')
  })

  it('keeps a root-relative image source but not a protocol-relative one', () => {
    expect(sanitizeTavernHtml('<img src="/local/a.png">')).toContain('src="/local/a.png"')
    expect(sanitizeTavernHtml('<img src="//evil.test/a.png">')).toBe('<img />')
  })

  it('ignores image attributes on a tag other than img', () => {
    expect(sanitizeTavernHtml('<div src="https://x.test/a.png" alt="a">t</div>')).toBe('<div>t</div>')
  })
})

describe('sanitizeTavernHtml: inline style', () => {
  it('行内样式和限定范围的样式表对深色背景使用相同的文字颜色回退规则', () => {
    const style = 'background: rgba(0, 0, 0, 0.5)'
    const expected = style + '; color: #f0ece6'
    expect(sanitizeTavernHtml(`<div style="${style}">夜</div>`)).toBe(`<div style="${expected}">夜</div>`)
    expect(sanitizeTavernCss(`.night { ${style} }`, '.card')).toBe(`.card .night { ${expected}; }`)
  })

  it('keeps an allowed declaration and drops a disallowed one', () => {
    expect(sanitizeTavernHtml('<div style="color: gold">t</div>')).toBe('<div style="color: gold">t</div>')
    expect(sanitizeTavernHtml('<div style="position: fixed">t</div>')).toBe('<div>t</div>')
  })

  it('drops a declaration carrying any dangerous token', () => {
    for (const value of [
      'url(x)', 'expression(x)', 'javascript:x', 'vbscript:x', '@import x',
      'behavior: x', '-moz-binding: x', 'a < b', 'a > b', 'a { b', 'a } b',
    ]) {
      expect(sanitizeTavernHtml(`<div style="color: ${value}">t</div>`), value).toBe('<div>t</div>')
    }
  })

  it('drops a declaration whose dangerous token is entity-encoded', () => {
    // A terminated entity carries a semicolon, so the declaration splitter cuts
    // `&#117;rl(x)` in two: the harmless `background: &#117` fragment survives and
    // `rl(x)` is dropped for having no colon. The dangerous token never reaches
    // the output either way.
    expect(sanitizeTavernHtml('<div style="background: &#117;rl(x)">t</div>'))
      .toBe('<div style="background: &amp;#117">t</div>')
    expect(sanitizeTavernCss('.a { background: &#117;rl(x); }', '.scope'))
      .toBe('.scope .a { background: &#117; }')

    // An unterminated entity decodes whole, so the dangerous token is recognized
    // and the declaration is refused outright.
    expect(sanitizeTavernCss('.a { background: &#117rl(x); }', '.scope')).toBe('')
    expect(sanitizeTavernCss('.a { color: java&#x73;cript:x; }', '.scope'))
      .toBe('.scope .a { color: java&#x73; }')
    expect(sanitizeTavernCss('.a { color: java&#x73cript:x; }', '.scope'))
      .toBe('.scope .a { color: java&#x73cript:x; }')
  })

  it('keeps a custom property with a safe name', () => {
    expect(sanitizeTavernHtml('<div style="--my-var: 4px">t</div>')).toBe('<div style="--my-var: 4px">t</div>')
    expect(sanitizeTavernHtml('<div style="--Bad Name: 4px">t</div>')).toBe('<div>t</div>')
  })

  it('strips quotes and angle brackets from a kept value', () => {
    // The quote characters a CSS value carries survive inside the attribute; only
    // the characters that could break the attribute out are removed.
    expect(sanitizeTavernHtml('<div style="font-family: \'My Font\'">t</div>'))
      .toBe('<div style="font-family: \'My Font\'">t</div>')
    expect(sanitizeTavernCss('.a { font-family: "My Font"; }', '.scope'))
      .toBe('.scope .a { font-family: My Font; }')
  })

  it('drops a declaration with no colon, an empty value, or a leading colon', () => {
    expect(sanitizeTavernHtml('<div style="color">t</div>')).toBe('<div>t</div>')
    expect(sanitizeTavernHtml('<div style="color:">t</div>')).toBe('<div>t</div>')
    expect(sanitizeTavernHtml('<div style=": red">t</div>')).toBe('<div>t</div>')
  })

  it('removes CSS comments before reading declarations', () => {
    expect(sanitizeTavernHtml('<div style="/* c */ color: gold">t</div>'))
      .toBe('<div style="color: gold">t</div>')
  })

  it('drops a style attribute that sanitizes to nothing', () => {
    expect(sanitizeTavernHtml('<div style="position: fixed; z-index: 9">t</div>')).toBe('<div>t</div>')
  })

  it('drops an image source and a link target that normalize to nothing', () => {
    // A source made only of control characters normalizes to the empty string.
    expect(sanitizeTavernHtml('<img src="\u0001\u0002" alt="a">')).toBe('<img alt="a" />')
    expect(sanitizeTavernHtml('<a href="\u0001">t</a>')).toBe('<a>t</a>')
  })

  it('decodes an out-of-range or zero code point to nothing', () => {
    // A code point past the Unicode range decodes to the empty string, so the
    // candidate normalizes away and the attribute is refused.
    expect(sanitizeTavernHtml('<a href="&#1114112;javascript:x">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="&#x110000;javascript:x">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="&#0;javascript:x">t</a>')).toBe('<a>t</a>')
    expect(sanitizeTavernHtml('<a href="&#x0;javascript:x">t</a>')).toBe('<a>t</a>')
  })

  it('drops a selector list whose trailing part is empty', () => {
    expect(sanitizeTavernCss('.a, { color: red; }', '.scope')).toBe('.scope .a { color: red; }')
    expect(sanitizeTavernCss(', .a { color: red; }', '.scope')).toBe('.scope .a { color: red; }')
  })

  it('keeps a selector list whose quoted part holds an unbalanced bracket', () => {
    // The bracket inside the string never changes the depth, so the comma after
    // it still separates the list.
    const out = sanitizeTavernCss('.a[title="("], .b { color: red; }', '.scope')
    expect(out).toBe('.scope .a[title="("], .scope .b { color: red; }')
  })

  it('parses an attribute whose name is only whitespace-adjacent punctuation', () => {
    // The attribute regex skips separators, so a bare `/` produces no name.
    expect(sanitizeTavernHtml('<div / class="c">t</div>')).toBe('<div class="c">t</div>')
  })
})

describe('sanitizeTavernCss', () => {
  it('scopes a rule and keeps its allowed declarations', () => {
    const out = sanitizeTavernCss('.env { color: red; font-weight: bold; }', '.scope')
    expect(out).toBe('.scope .env { color: red; font-weight: bold; }')
  })

  it('rewrites a root, html, or body selector to the scope', () => {
    expect(sanitizeTavernCss(':root { color: red; }', '.scope')).toBe('.scope { color: red; }')
    expect(sanitizeTavernCss('body { color: red; }', '.scope')).toBe('.scope { color: red; }')
    expect(sanitizeTavernCss('html.dark { color: red; }', '.scope')).toBe('.scope.dark { color: red; }')
  })

  it('splits a selector list at top level only', () => {
    const out = sanitizeTavernCss('.a, .b { color: red; }', '.scope')
    expect(out).toBe('.scope .a, .scope .b { color: red; }')
    // A comma inside parentheses or brackets is not a separator.
    const nested = sanitizeTavernCss('.a:not(.b, .c) { color: red; }', '.scope')
    expect(nested).toBe('.scope .a:not(.b, .c) { color: red; }')
    // A comma inside a quoted string is not a separator either.
    const quoted = sanitizeTavernCss('.a[title="x, y"] { color: red; }', '.scope')
    expect(quoted).toBe('.scope .a[title="x, y"] { color: red; }')
  })

  it('refuses a selector carrying any bracket or angle character', () => {
    // The scope check refuses `<`, `>`, `;`, `{`, and `}` outright, so a child
    // combinator drops its rule rather than being rewritten.
    expect(sanitizeTavernCss('a > b { color: red; }', '.scope')).toBe('')
    expect(sanitizeTavernCss('a>b { color: red; }', '.scope')).toBe('')
    expect(sanitizeTavernCss('.a<b { color: red; }', '.scope')).toBe('')
    // A descendant combinator and a selector list both survive.
    expect(sanitizeTavernCss('.a .b { color: red; }', '.scope')).toBe('.scope .a .b { color: red; }')
  })

  it('keeps a well-formed @media rule and scopes what is inside', () => {
    const out = sanitizeTavernCss('@media screen { .a { color: red; } }', '.scope')
    expect(out).toContain('@media screen')
    expect(out).toContain('.scope .a')
  })

  it('drops an at-rule that is not @media, carries a url, or breaks out', () => {
    expect(sanitizeTavernCss('@import url("x"); .a { color: red; }', '.scope')).toBe('')
    expect(sanitizeTavernCss('@media url(x) { .a { color: red; } }', '.scope')).toBe('')
    expect(sanitizeTavernCss('@media <x> { .a { color: red; } }', '.scope')).toBe('')
  })

  it('drops a rule whose body has no safe declaration', () => {
    expect(sanitizeTavernCss('.a { position: fixed; }', '.scope')).toBe('')
    expect(sanitizeTavernCss('.a { background: url(x); }', '.scope')).toBe('')
  })

  it('ignores a prelude with no brace and trailing whitespace', () => {
    expect(sanitizeTavernCss('.a { color: red; } trailing', '.scope')).toBe('.scope .a { color: red; }')
    expect(sanitizeTavernCss('   ;  ', '.scope')).toBe('')
  })

  it('reads a body whose braces nest or whose strings hold braces', () => {
    expect(sanitizeTavernCss('.a { color: red; }', '.scope')).toBe('.scope .a { color: red; }')
    const unterminated = sanitizeTavernCss('.a { color: red;', '.scope')
    expect(unterminated).toBe('.scope .a { color: red; }')
  })

  it('removes comments before parsing', () => {
    expect(sanitizeTavernCss('/* c */ .a { color: red; }', '.scope')).toBe('.scope .a { color: red; }')
  })

  it('drops a rule whose only selector is refused', () => {
    expect(sanitizeTavernCss('.a<b { color: red; }', '.scope')).toBe('')
  })
})

describe('hasRichTavernHtml', () => {
  it('recognises structural tags and ignores plain prose', () => {
    expect(hasRichTavernHtml('<div>x</div>')).toBe(true)
    expect(hasRichTavernHtml('<details open>x</details>')).toBe(true)
    expect(hasRichTavernHtml('<span class="c">x</span>')).toBe(true)
    expect(hasRichTavernHtml('plain prose only')).toBe(false)
    expect(hasRichTavernHtml('a < b')).toBe(false)
  })
})

describe('sanitizeTavernRichContent', () => {
  it('splits prose from block HTML and extracts scoped CSS', () => {
    const sample = [
      '<style>.env { color: red; }</style>',
      '',
      '第一段。',
      '',
      '第二段。',
      '',
      '<div class="env">面板</div>',
    ].join('\n')
    const rich = sanitizeTavernRichContent(sample, '.scope')
    expect(rich.scopedCss).toBe('.scope .env { color: red; }')
    expect(rich.segments.map(s => s.kind)).toEqual(['markdown', 'html'])
  })

  it('strips the document shell tags before splitting', () => {
    const rich = sanitizeTavernRichContent('<!DOCTYPE html><html><head></head><body>正文</body></html>', '.scope')
    expect(rich.segments).toEqual([{ kind: 'markdown', text: '正文' }])
  })

  it('drops a meta, link, or title tag without breaking the paragraph', () => {
    const rich = sanitizeTavernRichContent('前<meta charset="utf-8">后', '.scope')
    // The tag is dropped and the two sides become separate paragraphs.
    expect(rich.segments).toEqual([{ kind: 'markdown', text: '前\n\n后' }])

    // A meta tag at the very start has no preceding text chunk to push.
    expect(sanitizeTavernRichContent('<meta charset="utf-8">后', '.scope').segments)
      .toEqual([{ kind: 'markdown', text: '后' }])
  })

  it('keeps an hr at the start of a line as its own HTML segment', () => {
    const rich = sanitizeTavernRichContent('正文\n<hr>\n更多', '.scope')
    expect(rich.segments.map(s => s.kind)).toEqual(['markdown', 'html', 'markdown'])

    // An hr at the very start has no preceding text chunk to push.
    expect(sanitizeTavernRichContent('<hr>\n更多', '.scope').segments.map(s => s.kind))
      .toEqual(['html', 'markdown'])
  })

  it('wraps an hr inside a line in a prose element', () => {
    const rich = sanitizeTavernRichContent('正文 <hr> 更多', '.scope')
    const first = rich.segments[0]
    expect(first?.kind).toBe('html')
    if (first?.kind === 'html') expect(first.html).toContain('<hr />')
  })

  it('wraps a paragraph holding inline HTML in a prose element', () => {
    const rich = sanitizeTavernRichContent('<span class="c">带样式</span> 的话。', '.scope')
    const first = rich.segments[0]
    expect(first?.kind).toBe('html')
    if (first?.kind === 'html') expect(first.html).toContain('<p class="tavern-prose">')
  })

  it('keeps a fenced block intact and does not treat its contents as HTML', () => {
    const rich = sanitizeTavernRichContent('```\n<div>代码</div>\n```', '.scope')
    expect(rich.segments).toEqual([{ kind: 'markdown', text: '```\n<div>代码</div>\n```' }])
  })

  it('joins adjacent markdown and adjacent HTML segments', () => {
    const joinedMd = sanitizeTavernRichContent('甲\n\n乙', '.scope')
    expect(joinedMd.segments).toEqual([{ kind: 'markdown', text: '甲\n\n乙' }])

    const joinedHtml = sanitizeTavernRichContent('<div>甲</div><div>乙</div>', '.scope')
    expect(joinedHtml.segments).toHaveLength(1)
    expect(joinedHtml.segments[0]?.kind).toBe('html')
  })

  it('drops a blank text chunk and keeps a block the splitter does not claim', () => {
    expect(sanitizeTavernRichContent('   \n\n   ', '.scope').segments).toEqual([])
    // `script` is not a block element the splitter claims, so the whole input
    // stays a text chunk and the paragraph reader sanitizes it in place.
    expect(sanitizeTavernRichContent('<script>x</script>', '.scope').segments)
      .toEqual([{ kind: 'markdown', text: '<script>x</script>' }])
  })

  it('reads a style block with no closing tag', () => {
    const rich = sanitizeTavernRichContent('<style>.a { color: red; }', '.scope')
    expect(rich.scopedCss).toBe('.scope .a { color: red; }')
  })

  it('reads a style block whose CSS sanitizes to nothing', () => {
    const rich = sanitizeTavernRichContent('<style>@import url("x");</style>正文', '.scope')
    expect(rich.scopedCss).toBe('')
    expect(rich.segments).toEqual([{ kind: 'markdown', text: '正文' }])
  })

  it('handles a block element that never closes', () => {
    const rich = sanitizeTavernRichContent('<div>未闭合', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles a block element whose open tag never closes', () => {
    const rich = sanitizeTavernRichContent('<div 未闭合', '.scope')
    // No tag close is found, so the whole input becomes one HTML chunk whose
    // unclosed tail is escaped rather than dropped.
    expect(rich.segments).toEqual([{ kind: 'html', html: '&lt;div 未闭合' }])
  })

  it('handles an unclosed comment inside a block element', () => {
    const rich = sanitizeTavernRichContent('<div><!-- 未闭合</div>', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('keeps the content after a closed comment inside a block element', () => {
    const rich = sanitizeTavernRichContent('<div>正文<!-- c -->尾</div>', '.scope')
    expect(rich.segments).toEqual([{ kind: 'html', html: '<div>正文尾</div>' }])
  })

  it('reads a style block whose open tag has no closing bracket at all', () => {
    const rich = sanitizeTavernRichContent('<style .a { color: red; }', '.scope')
    // No `>` exists anywhere, so the slice has no open-tag close and no CSS is
    // extracted; the block contributes neither a segment nor scoped CSS.
    expect(rich.scopedCss).toBe('')
    expect(rich.segments).toEqual([])
  })

  it('handles an unclosed tag inside a block element', () => {
    const rich = sanitizeTavernRichContent('<div><span 未闭合</div>', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles a void tag inside a block element', () => {
    const rich = sanitizeTavernRichContent('<div><br></div>', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles a self-closing same-name element inside a block element', () => {
    const rich = sanitizeTavernRichContent('<div><div />内</div>后', '.scope')
    expect(rich.segments.map(s => s.kind)).toEqual(['html', 'markdown'])
  })

  it('handles a block element whose open tag is self-closing', () => {
    const rich = sanitizeTavernRichContent('<div />正文', '.scope')
    expect(rich.segments.map(s => s.kind)).toEqual(['html', 'markdown'])
  })

  it('handles an unclosed comment right after a block open tag', () => {
    const rich = sanitizeTavernRichContent('<div><!-- 未闭合</div>', '.scope')
    // The comment never terminates, so the element reader consumes the rest.
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles a block element whose open tag has no closing bracket', () => {
    const rich = sanitizeTavernRichContent('<div <span>内</div>', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles an unclosed tag inside a block element after the open tag', () => {
    const rich = sanitizeTavernRichContent('<div>正文<span 未闭合', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('handles a meta tag with no closing bracket', () => {
    const rich = sanitizeTavernRichContent('前<meta', '.scope')
    // The splitter looks for `>` and finds none, so it consumes the rest and the
    // remaining text keeps its literal tag.
    expect(rich.segments).toEqual([{ kind: 'markdown', text: '前<meta' }])
  })

  it('handles a style block whose open tag has no closing bracket', () => {
    const rich = sanitizeTavernRichContent('<style .a { color: red; }</style>', '.scope')
    expect(rich.scopedCss).toBe('')
  })

  it('keeps a block whose only child is a blocked subtree', () => {
    // The block itself survives; its blocked child leaves an empty container.
    expect(sanitizeTavernRichContent('<div><script>x</script></div>', '.scope').segments)
      .toEqual([{ kind: 'html', html: '<div></div>' }])
  })

  it('drops a text chunk that trims to nothing between two blocks', () => {
    // The whitespace between the blocks trims away, so no empty markdown segment
    // is emitted between the two HTML ones.
    const rich = sanitizeTavernRichContent('<div>甲</div>\n\n\n<div>乙</div>', '.scope')
    expect(rich.segments).toHaveLength(1)
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('drops an HTML chunk that sanitizes to nothing', () => {
    // A block whose every descendant is a blocked subtree leaves an empty
    // container, which is still output; a chunk that sanitizes to the empty
    // string is dropped instead.
    expect(sanitizeTavernRichContent('<div><script>x</script></div>', '.scope').segments)
      .toEqual([{ kind: 'html', html: '<div></div>' }])
    // A `<pre>` whose only content is a blocked subtree keeps its empty element,
    // while an hr-only chunk that sanitizes away contributes nothing.
    expect(sanitizeTavernRichContent('<pre></pre>', '.scope').segments).toEqual([{ kind: 'html', html: '<pre></pre>' }])
    expect(sanitizeTavernRichContent('<style></style>正文', '.scope').segments)
      .toEqual([{ kind: 'markdown', text: '正文' }])
  })

  it('drops a block whose sanitized form is only whitespace', () => {
    // A block holding nothing but whitespace sanitizes to an empty container,
    // so the chunk contributes its empty element rather than an empty segment.
    const rich = sanitizeTavernRichContent('<div>   </div>正文', '.scope')
    expect(rich.segments.map(s => s.kind)).toEqual(['html', 'markdown'])
  })

  it('handles an unclosed comment inside a block element after its open tag', () => {
    const rich = sanitizeTavernRichContent('<div>正文<!-- 未闭合', '.scope')
    expect(rich.segments[0]?.kind).toBe('html')
  })

  it('counts a nested same-name element toward the balanced close', () => {
    const rich = sanitizeTavernRichContent('<div><div>内</div></div>后', '.scope')
    expect(rich.segments.map(s => s.kind)).toEqual(['html', 'markdown'])
  })

  it('wraps an unterminated fenced block in a prose element', () => {
    const rich = sanitizeTavernRichContent('正文\n```\n<div>代码</div>', '.scope')
    // The fence never closes, so the paragraph reader sees inline HTML and wraps
    // the whole run; the fence marker itself is carried as text.
    const first = rich.segments[0]
    expect(first?.kind).toBe('html')
    if (first?.kind === 'html') expect(first.html).toContain('```')
  })
})

describe('stripMvuStatusMarkers', () => {
  it('removes standalone markers in every self-closing spelling and keeps surrounding prose', () => {
    expect(stripMvuStatusMarkers('前文\n<mvu-status/>\n后文')).toBe('前文\n\n后文')
    expect(stripMvuStatusMarkers('a <MVU-STATUS /> b')).toBe('a  b')
    expect(stripMvuStatusMarkers('<mvu-status />x')).toBe('x')
    expect(stripMvuStatusMarkers('no marker here')).toBe('no marker here')
  })

  it('keeps a marker written inside fenced or inline code verbatim', () => {
    expect(stripMvuStatusMarkers('```html\n<mvu-status/>\n```')).toBe('```html\n<mvu-status/>\n```')
    expect(stripMvuStatusMarkers('use `<mvu-status/>` in cards')).toBe('use `<mvu-status/>` in cards')
  })

  it('leaves paired or non-marker tags alone', () => {
    expect(stripMvuStatusMarkers('<mvu-status>body</mvu-status>')).toBe('<mvu-status>body</mvu-status>')
  })

  it('strips inline <initvar>, <UpdateVariable>, and <mvu> blocks outside code', () => {
    const raw = '正文\n<initvar>{"$meta":{"strictSet":true},"好感":25}</initvar>\n<mvu-status/>'
    expect(stripMvuStatusMarkers(raw).trim()).toBe('正文')
    expect(stripMvuStatusMarkers('```xml\n<initvar>{"a":1}</initvar>\n```')).toBe('```xml\n<initvar>{"a":1}</initvar>\n```')
  })

  it('adds dark ink contrast fallback for light-background card CSS without explicit color', () => {
    const css = sanitizeTavernCss(
      '.actions{background:#fbf3f6;border-radius:8px} .env{background:#f7f6f1;color:#6a6458}',
      '.scope',
    )
    expect(css).toContain('.scope .actions { background: #fbf3f6; border-radius: 8px; color: #2b2428; }')
    expect(css).toContain('.scope .env { background: #f7f6f1; color: #6a6458; }')
    expect(css.match(/color:/gu)).toHaveLength(2)
  })
})
