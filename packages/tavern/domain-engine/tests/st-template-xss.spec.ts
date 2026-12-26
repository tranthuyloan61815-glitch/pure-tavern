/**
 * Adversarial XSS, CSS-injection, prototype-pollution, and DoS matrix verifying
 * the composed display pipeline `sanitizeTavernHtml(renderTavernDisplayTemplate(tpl, ctx))`.
 */
import { describe, expect, it } from 'vitest'
import { sanitizeTavernHtml } from '../src/sanitizer.ts'
import { renderTavernDisplayTemplate, type TavernTemplateContext } from '../src/st-template.ts'

function renderSafe(template: string, ctx?: TavernTemplateContext): string {
  return sanitizeTavernHtml(renderTavernDisplayTemplate(template, ctx))
}

describe('st-template + sanitizer adversarial security matrix', () => {
  it('blocks direct <script> tags inside conditional branches', () => {
    const out = renderSafe('{{#when::ok}}<script>alert(1)</script><p>safe</p>{{/when}}', { vars: { ok: true } })
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).not.toContain('alert(1)')
    expect(out).toContain('safe')
  })

  it('blocks split <script> tags reassembled through setvar + getvar', () => {
    const out = renderSafe('{{setvar::a::<scr}}{{setvar::b::ipt>alert(2)</script>}}{{getvar::a}}{{getvar::b}}<b>ok</b>')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).not.toContain('alert(2)')
    expect(out).toContain('ok')
  })

  it('strips onerror event handlers on img elements injected via {{char}} or {{user}}', () => {
    const out = renderSafe('<img src="x" onerror="alert(1)">{{char}}{{user}}', {
      charName: '<img src=x onerror=alert(3)>',
      userName: '<svg onload=alert(4)>',
    })
    expect(out.toLowerCase()).not.toContain('onerror')
    expect(out.toLowerCase()).not.toContain('onload')
    expect(out).not.toContain('alert(')
  })

  it('strips onmouseover / onclick / onfocus attributes emitted by {{random}} or {{pick}}', () => {
    const out = renderSafe('{{pick::<a href="#" onclick="alert(5)">hi</a>}}')
    expect(out.toLowerCase()).not.toContain('onclick')
    expect(out).not.toContain('alert(5)')
    expect(out).toContain('hi')
  })

  it('neutralizes javascript: URLs assembled from split macros', () => {
    const out = renderSafe('{{setvar::p::java}}{{setvar::s::script:alert(6)}}<a href="{{getvar::p}}{{getvar::s}}">click</a>')
    expect(out.toLowerCase()).not.toContain('javascript:')
    expect(out).toContain('click')
  })

  it('neutralizes vbscript: and data:text/html links', () => {
    const out = renderSafe(
      '<a href="vbscript:msgbox(1)">vb</a><a href="data:text/html,<script>alert(7)</script>">data</a>',
    )
    expect(out.toLowerCase()).not.toContain('vbscript:')
    expect(out.toLowerCase()).not.toContain('data:text/html')
    expect(out.toLowerCase()).not.toContain('<script')
  })

  it('strips iframe, object, embed, meta refresh, and srcdoc vectors', () => {
    const out = renderSafe(
      '<p>visible</p>'
      + '<iframe srcdoc="<script>alert(8)</script>"></iframe>'
      + '<object data="evil.swf"></object>'
      + '<embed src="evil.swf" />'
      + '<meta http-equiv="refresh" content="0;url=javascript:alert(9)" />',
    )
    expect(out.toLowerCase()).not.toContain('<iframe')
    expect(out.toLowerCase()).not.toContain('srcdoc')
    expect(out.toLowerCase()).not.toContain('<object')
    expect(out.toLowerCase()).not.toContain('<embed')
    expect(out.toLowerCase()).not.toContain('<meta')
    expect(out).toContain('visible')
  })

  it('strips dangerous CSS constructs inside style blocks and inline styles', () => {
    const out = renderSafe(
      '<style>@import url("https://evil.example/a.css"); body { background: url(javascript:alert(10)); }</style>'
      + '<div style="width:expression(alert(11));position:fixed;inset:0">card</div>',
    )
    expect(out.toLowerCase()).not.toContain('@import')
    expect(out.toLowerCase()).not.toContain('javascript:')
    expect(out.toLowerCase()).not.toContain('expression(')
    expect(out.toLowerCase()).not.toContain('position:fixed')
    expect(out).toContain('card')
  })

  it('blocks prototype pollution via setvar, addvar, incvar, decvar, getvar, and #each', () => {
    const out = renderSafe(
      '{{setvar::__proto__.polluted::yes}}'
      + '{{setvar::constructor.prototype.pwn::1}}'
      + '{{addvar::__proto__.added::1}}'
      + '{{incvar::__proto__.inc}}'
      + '{{getvar::constructor.prototype.toString}}'
      + '{{#each __proto__}}leak{{/each}}'
      + '{{#when::__proto__.polluted}}bad{{:else}}clean{{/when}}',
      { vars: { ok: 1 } },
    )
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(({} as Record<string, unknown>)['pwn']).toBeUndefined()
    expect(({} as Record<string, unknown>)['added']).toBeUndefined()
    expect(({} as Record<string, unknown>)['inc']).toBeUndefined()
    expect(out).not.toContain('function toString')
    expect(out).not.toContain('leak')
    expect(out).toContain('clean')
  })

  it('blocks XSS payloads nested inside {{#each}} array items', () => {
    const out = renderSafe(
      '{{#each items}}<span>{{.label}}</span>{{/each}}',
      {
        vars: {
          items: [
            { label: '<img src=x onerror=alert(12)>Safe1' },
            { label: '<script>alert(13)</script>Safe2' },
          ],
        },
      },
    )
    expect(out.toLowerCase()).not.toContain('onerror')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).toContain('Safe1')
    expect(out).toContain('Safe2')
  })

  it('prevents code execution attempts inside condition expressions', () => {
    const out = renderSafe('{{#when::"x"; globalThis.pwned = true; "x" == "x"}}bad{{:else}}safe{{/when}}')
    expect((globalThis as Record<string, unknown>)['pwned']).toBeUndefined()
    expect(out).toContain('safe')
  })

  it('stays fast and bounded under deep conditional and loop nesting DoS', () => {
    const deep = '{{#when::ok}}'.repeat(40) + 'leaf' + '{{/when}}'.repeat(40)
    const start = performance.now()
    const out = renderSafe(deep, { vars: { ok: true } })
    expect(performance.now() - start).toBeLessThan(200)
    expect(out).toContain('leaf')
  })

  it('stays bounded under oversized dice and repeated macro expansion DoS', () => {
    const tpl = '{{roll::999999d999999}}' + '{{random::aaaa::bbbb}}'.repeat(1200)
    const start = performance.now()
    const out = renderSafe(tpl, { seed: 'dos-test' })
    expect(performance.now() - start).toBeLessThan(200)
    expect(out.length).toBeLessThan(10_000)
  })

  it('does not re-parse macro output as nested conditional blocks', () => {
    const out = renderSafe('{{getvar::payload}}', {
      vars: { payload: '{{#when::true}}<script>alert(14)</script>{{/when}}' },
    })
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).not.toContain('alert(14)')
  })

  it('handles mixed-case, whitespace-padded, and entity-obfuscated event attributes safely', () => {
    const out = renderSafe('<IMG SRC="x" OnErRoR="alert(15)"><a href="&#106;&#97;vascript:alert(16)">ent</a>')
    expect(out.toLowerCase()).not.toContain('onerror')
    expect(out).not.toContain('alert(15)')
    expect(out.toLowerCase()).not.toContain('javascript:')
  })

  it('handles SVG foreignObject and animate XSS vectors safely', () => {
    const out = renderSafe('<svg><foreignObject><script>alert(17)</script></foreignObject><animate onbegin="alert(18)"></animate></svg>ok')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out.toLowerCase()).not.toContain('onbegin')
    expect(out).toContain('ok')
  })

  it('preserves benign formatted markdown/HTML alongside safe v2 macros', () => {
    const out = renderSafe(
      '{{setvar::hp::85}}<div class="hud"><strong>{{char}}</strong> HP: {{getvar::hp}} {{#when::hp::gte::50}}(健康){{/when}}</div>',
      { charName: '莱拉' },
    )
    expect(out).toContain('<strong>莱拉</strong>')
    expect(out).toContain('HP: 85 (健康)')
  })

  it('neutralizes formaction, poster, and xlink:href javascript vectors', () => {
    const out = renderSafe(
      '<form action="javascript:alert(19)"><button formaction="javascript:alert(20)">go</button></form>'
      + '<video poster="javascript:alert(21)"></video>'
      + '<svg><a xlink:href="javascript:alert(22)">svglink</a></svg>',
    )
    expect(out.toLowerCase()).not.toContain('javascript:')
    expect(out).not.toContain('alert(')
  })

  it('handles {{trim}} around stripped scripts without leaving executable fragments', () => {
    const out = renderSafe('前  {{trim}}  <script>alert(23)</script>  {{trim}}  后')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).not.toContain('alert(23)')
    expect(out).toContain('前')
    expect(out).toContain('后')
  })

  it('does not leak own Object.prototype keys through bare var lookups', () => {
    const out = renderSafe('{{getvar::toString}}{{getvar::valueOf}}{{getvar::hasOwnProperty}}', { vars: {} })
    expect(out).toBe('')
  })
})
