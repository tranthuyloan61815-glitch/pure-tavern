import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  type GenerateOptions,
  type StreamChunk,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { parseCharacterCardBuffer } from '@deepseek-ai/dsh-tavern-asset-library/src/card-parser.ts'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'
import { TavernBackgroundRunner } from '../src/background-runner.ts'
import { MAX_TAVERN_BODY_BYTES } from '../src/http-routes.ts'
import { applyMvuCommands, extractInitVar, extractMvuUpdateRules, parseInlineMvuCommands } from '../src/mvu-engine.ts'
import { ConfigSchema, DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { expandDynamicMacros, isTavernFalsy } from '../src/macro-slash.ts'
import { evaluateNarrativeDamper, mergeWorldInfoEntries } from '../src/preset-engine.ts'
import { computeMacroVarOpsCommit } from '../src/prompt-assembler.ts'
import { applyTavernRegex, hasCatastrophicBacktracking } from '../src/regex-engine.ts'
import { sanitizeTavernCss, sanitizeTavernHtml, sanitizeTavernRichContent } from '../src/sanitizer.ts'
import { TAVERN_REGEX_PLACEMENT, type MvuCommand, type TavernRegexRule, type TavernWorldInfoEntry } from '../src/types.ts'
import { evaluateWorldInfo } from '../src/world-info.ts'

/** One response from a running tavern server. */
interface HttpResult {
  readonly status: number
  readonly json: Record<string, unknown>
}

/** Issue one request against a running tavern server. */
type HttpCaller = (method: string, path: string, body?: string) => Promise<HttpResult>

/**
 * Build a caller for a running tavern server.
 *
 * `content-length` is set explicitly: a chunked request leaves the server
 * waiting for a body it never sees.
 */
function makeHttpCaller(port: number): HttpCaller {
  return (method, path, body) =>
    new Promise<HttpResult>((resolve, reject) => {
      const headers: Record<string, string> = { host: `127.0.0.1:${port}` }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = String(Buffer.byteLength(body))
      }
      const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }) }
          catch { resolve({ status: res.statusCode ?? 0, json: {} }) }
        })
      })
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })
}

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly outputs: string[]) { super() }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = this.outputs.shift() ?? 'Okay.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const stop = ctx.on('agent/status', ({ agent: target, status }) => {
      if (target === agent && status === 'idle') {
        stop()
        resolve()
      }
    })
  })
}

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

describe('@deepseek-ai/dsh-tavern-domain-engine security & core domain', () => {
  it('recursively strips nested XSS, SVG/script, entity-obfuscated URLs, and unsafe inline styles', () => {
    const attacks = [
      '<section><img src="x" onerror="alert(1)"></section>',
      '<details open><summary>Status</summary><svg onload="alert(2)"><set attributeName="onbegin" to="alert(3)"></svg></details>',
      '<a href="&#106;&#97;vascript:alert(4)">click</a>',
      '<img src="data:image/svg+xml,<svg onload=alert(5)>">',
      '<div style="color: gold; background: url(javascript:alert(6)); expression(alert(7))">Safe</div>',
      '<script>alert(8)</script><b>Visible</b>',
    ]
    const clean = sanitizeTavernHtml(attacks.join('\n'))
    expect(clean).not.toContain('onerror')
    expect(clean).not.toContain('onload')
    expect(clean).not.toContain('<svg')
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('javascript:')
    expect(clean).not.toContain('data:image/svg+xml')
    expect(clean).not.toContain('expression(')
    expect(clean).toContain('<b>Visible</b>')
    expect(clean).toContain('color: gold')
  })

  it('scopes card <style> CSS safely and preserves prose paragraph breaks alongside rich HTML panels', () => {
    const sample = [
      '<style>',
      '.env { background: #f7f6f1; url("https://evil.invalid"); }',
      '.txt { color: #a2436b; font-style: italic; }',
      '@import url("https://evil.invalid/a.css");',
      '</style>',
      '',
      '第一段叙事正文，保留自然分段。',
      '',
      '第二段叙事正文，继续推进场景。',
      '',
      '<span class="txt">“这句话带粉色斜体。”</span> 她低头说完，又坐回去。',
      '',
      '<div id="chat-ui-ruka8x2z"><details><summary>状态栏</summary><div class="content-box"><div class="tk-r">进度：<span>⭐☆☆☆☆</span></div></div></details></div>',
    ].join('\n')

    const rich = sanitizeTavernRichContent(sample, '.dsh-tv-test')
    expect(rich.scopedCss).toContain('.dsh-tv-test .env')
    expect(rich.scopedCss).toContain('background: #f7f6f1')
    expect(rich.scopedCss).not.toContain('evil.invalid')
    expect(rich.scopedCss).not.toContain('@import')
    expect(rich.segments).toHaveLength(2)
    expect(rich.segments[0]).toEqual({
      kind: 'markdown',
      text: '第一段叙事正文，保留自然分段。\n\n第二段叙事正文，继续推进场景。',
    })
    expect(rich.segments[1]?.kind).toBe('html')
    if (rich.segments[1]?.kind === 'html') {
      expect(rich.segments[1].html).toContain('<p class="tavern-prose"><span class="txt">“这句话带粉色斜体。”</span>')
      expect(rich.segments[1].html).toContain('id="chat-ui-ruka8x2z"')
      expect(rich.segments[1].html).toContain('class="content-box"')
    }
    expect(sanitizeTavernHtml('<div>A & B；性&#8203;器&#8203;官</div>')).toBe('<div>A &amp; B；性&#8203;器&#8203;官</div>')
    expect(sanitizeTavernCss('body { color: red; }', '.scope')).toContain('.scope { color: red; }')
  })

  it('escapes regex metacharacters in userName inside evaluateNarrativeDamper', () => {
    expect(() => evaluateNarrativeDamper('[Alice+Bob] (test): *smiles*', '[Alice+Bob] (test).*?')).not.toThrow()
    const res = evaluateNarrativeDamper('User[1]+(ok): Hello?', 'User[1]+(ok)')
    expect(res.userDialogueSignal).toBe(true)
    expect(res.shouldInject).toBe(true)
  })

  it('keeps both World Info entries when a card book and a global book share an id', () => {
    const entry = (id: string, content: string): TavernWorldInfoEntry => ({
      id,
      comment: content,
      keys: [],
      secondaryKeys: [],
      content,
      enabled: true,
      constant: true,
      selective: false,
      selectiveLogic: 0,
      order: 100,
      depth: 4,
      position: 'before_char',
      role: 'system',
      probability: 100,
    })
    const merged = mergeWorldInfoEntries(
      [entry('wi-0', 'Global lore.'), entry('wi-1', 'More global lore.')],
      [entry('wi-0', 'Card lore.'), entry('wi-1', 'More card lore.')],
    )
    expect(merged).toHaveLength(4)
    expect(merged.map(e => e.id)).toEqual(['wi-0', 'wi-1', 'wi-0#2', 'wi-1#2'])
    expect(merged.map(e => e.content)).toContain('Global lore.')
    expect(merged.map(e => e.content)).toContain('More global lore.')
  })

  it('still dedupes a genuinely identical World Info entry across card and global books', () => {
    const entry: TavernWorldInfoEntry = {
      id: 'shared',
      comment: 'Shared',
      keys: ['lantern'],
      secondaryKeys: [],
      content: 'Identical lore.',
      enabled: true,
      constant: false,
      selective: false,
      selectiveLogic: 0,
      order: 100,
      depth: 4,
      position: 'before_char',
      role: 'system',
      probability: 100,
    }
    expect(mergeWorldInfoEntries([entry], [{ ...entry }])).toHaveLength(1)
  })

  it('reports an MVU command it could not apply instead of faking a diff entry', () => {
    const base = { bag: ['a', 'b'] }
    const applied = applyMvuCommands(base, [
      { op: 'set', path: 'bag.9', value: 'hole' },
      { op: 'add', path: 'bag.5.deep', value: 1 },
    ])
    expect(applied.changes).toHaveLength(0)
    expect(applied.rejected).toHaveLength(2)
    expect(applied.rejected.map(r => r.reason)).toEqual(['path not writable', 'path not writable'])
    expect(applied.nextState).toEqual(base)
  })

  it('still creates a missing intermediate path, which is writable by design', () => {
    const applied = applyMvuCommands({}, [{ op: 'add', path: 'missing.deep.path', value: 1 }])
    expect(applied.rejected).toHaveLength(0)
    expect(applied.changes).toHaveLength(1)
    expect(applied.nextState).toEqual({ missing: { deep: { path: 1 } } })
  })

  it('rejects an unsafe MVU path with a reason rather than dropping it silently', () => {
    const applied = applyMvuCommands({}, [
      { op: 'set', path: '__proto__.polluted', value: 1 },
      { op: 'set', path: 'a'.repeat(2000), value: 1 },
    ])
    expect(applied.changes).toHaveLength(0)
    expect(applied.rejected).toHaveLength(2)
    expect(applied.rejected.every(r => r.reason === 'unsafe path')).toBe(true)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('skips a regex rule whose pattern can backtrack catastrophically', () => {
    const rule = (findRegex: string): TavernRegexRule => ({
      id: 'r',
      scriptName: 'Rule',
      findRegex,
      replaceString: 'X',
      trimStrings: [],
      placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
      disabled: false,
      markdownOnly: false,
      promptOnly: false,
      runOnEdit: true,
    })
    const evil = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaab'
    expect(applyTavernRegex({
      text: evil,
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule('(a+)+b')],
    })).toBe(evil)
    expect(applyTavernRegex({
      text: evil,
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule('(\\w+|x)+b')],
    })).toBe(evil)
    // A bounded outer repetition over an unbounded inner one backtracks the same
    // way, so it is refused too.
    for (const pattern of ['(a+){2,}b', '(a+){3,}b', '(a*){2,}b']) {
      expect(hasCatastrophicBacktracking(pattern), pattern).toBe(true)
      expect(applyTavernRegex({
        text: evil,
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        rules: [rule(pattern)],
      })).toBe(evil)
    }
    // Ordinary patterns, including the status-card pattern cards actually ship,
    // still run.
    expect(applyTavernRegex({
      text: '<status>SAN 90</status>',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule('/<status>([\\s\\S]*?)<\\/status>/gi')],
    })).toBe('X')
    expect(applyTavernRegex({
      text: 'Hello (OOC: secret)',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [rule('/\\(OOC:[^)]*\\)/g')],
    })).toBe('Hello X')
  })

  it('runs a display rule the card parser migrated out of MD_DISPLAY', () => {
    // The executor skips a markdownOnly rule whenever the caller assembles a
    // prompt, which is every caller. A migration that carried SillyTavern's
    // markdownOnly + promptOnly over therefore made every display rule a no-op,
    // so the migrated rule must reach the prompt with neither flag set.
    const { card } = parseCharacterCardBuffer(Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Display',
        first_mes: 'Hi.',
        extensions: {
          regex_scripts: [{ id: 'md', findRegex: '/HELLO/g', replaceString: 'X', placement: [0] }],
        },
      },
    })), 'display.json')
    const migrated = card.embeddedRegex[0]
    expect(migrated?.markdownOnly).toBe(false)
    expect(migrated?.promptOnly).toBe(false)
    expect(applyTavernRegex({
      text: 'say HELLO now',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: migrated === undefined ? [] : [migrated],
      promptOnly: true,
    })).toBe('say X now')
  })

  it('evaluates recursive World Info, Regex placements, Macros/EJS, and MVU rules across global + card WI', () => {
    const wi = evaluateWorldInfo({
      entries: [
        {
          id: 'e1',
          comment: 'Tavern',
          keys: ['lantern'],
          secondaryKeys: [],
          content: 'Mention of secret crypt under {{char}}.',
          enabled: true,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 10,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
        },
        {
          id: 'e2',
          comment: 'Crypt Recursion',
          keys: ['crypt'],
          secondaryKeys: ['seal'],
          content: 'The seal opens only at midnight.',
          enabled: true,
          constant: false,
          selective: true,
          selectiveLogic: 2, // NOT_ANY
          order: 20,
          depth: 2,
          position: 'at_depth',
          role: 'system',
          probability: 100,
        },
      ],
      messages: ['She holds up a brass lantern.'],
      charName: 'Lyra',
      userName: 'Quinn',
    })
    expect(wi.activatedIds).toEqual(['e1', 'e2'])
    expect(wi.atDepth[0]?.content).toBe('The seal opens only at midnight.')

    const merged = [
      {
        id: 'init',
        comment: '[initvar]',
        keys: [],
        secondaryKeys: [],
        content: '{"gold": 5}',
        enabled: false,
        constant: false,
        selective: false,
        selectiveLogic: 0 as const,
        order: 1,
        depth: 0,
        position: 'before_char' as const,
        role: 'system' as const,
        probability: 100,
      },
      {
        id: 'rule',
        comment: '[mvu_update]',
        keys: [],
        secondaryKeys: [],
        content: 'Adjust gold after trade.',
        enabled: false,
        constant: false,
        selective: false,
        selectiveLogic: 0 as const,
        order: 2,
        depth: 0,
        position: 'before_char' as const,
        role: 'system' as const,
        probability: 100,
      },
    ]
    const init = extractInitVar(merged)!
    expect(init).toEqual({ gold: 5 })
    expect(extractMvuUpdateRules(merged)).toContain('Adjust gold')

    const cmds = parseInlineMvuCommands('<UpdateVariable>_.add("gold", 15); _.set("__proto__.polluted", 1)</UpdateVariable>')
    const next = applyMvuCommands(init, cmds)
    expect(next.nextState['gold']).toBe(20)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()

    const ejs = expandDynamicMacros('Gold=<%- getvar("gold") %> <% if (gold >= 20) { %>Rich<% } %>', { vars: next.nextState })
    expect(ejs).toBe('Gold=20 Rich')

    const rx = applyTavernRegex({
      text: 'Hello (OOC: secret)',
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      rules: [
        {
          id: 'r1',
          scriptName: 'Strip OOC',
          findRegex: '/\\(OOC:[^)]*\\)/g',
          replaceString: '',
          trimStrings: [],
          placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
          disabled: false,
          markdownOnly: true,
          promptOnly: false,
          runOnEdit: true,
        },
      ],
    })
    expect(rx.trim()).toBe('Hello')
  })

  it('integrates with ReactLoopAgent: injects dynamic card+WI+preset prompts and commits MVU state before turn end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-engine-'))
    tempDirs.push(dir)
    const adapter = new RecordingAdapter(['She slides the key across.<UpdateVariable>_.add("gold", -2)</UpdateVariable>'])

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)
    ctx.llm.registerAdapter(['mock'], adapter)

    try {
      const card = await ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
        name: 'Seraphina',
        description: 'Keeper of the Belltower.',
        first_mes: 'The bells chime once.',
        character_book: {
          entries: [
            { uid: 'init', comment: '[initvar]', content: '{"gold": 10}', enabled: false },
            { uid: 'lore', keys: ['key'], content: 'The brass key unlocks the belltower.', enabled: true, position: 0 },
          ],
        },
      })))
      await ctx.tavernAssets.store.upsertWorldBook({
        id: 'global-mvu',
        name: 'Global Rules',
        enabled: true,
        entries: [{
          id: 'g-mvu',
          comment: '[mvu_update]',
          keys: [],
          secondaryKeys: [],
          content: 'Emit _.add("gold", delta) inside <UpdateVariable>.',
          enabled: false,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 1,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
        }],
      })

      const { agent } = await ctx.agents.create({
        sessionId: SessionId('tavern-mvu-session'),
        agentOptions: { provider: 'mock', model: 'mock-rp' },
      })
      agent.session.append('tavern/card-bound', {
        cardId: card.cardId,
        cardName: card.name,
        cardRevisionId: card.cardRevisionId,
        greetings: [...card.greetings],
        initialGreetingIndex: 0,
      })
      agent.session.append('tavern/greeting', {
        cardId: card.cardId,
        cardName: card.name,
        greetingIndex: 0,
        greetingTotal: 1,
        message: {
          id: 'msg_g' as never,
          role: 'assistant',
          content: [{ type: 'text', text: card.greetings[0]! }],
          source: { kind: 'tavern-greeting', cardId: card.cardId, cardName: card.name, greetingIndex: 0, greetingTotal: 1 },
        },
      }, { surfaceOp: 'append' })

      const errors: unknown[] = []
      ctx.on('agent/error', ({ error }) => { errors.push(error) })

      const idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Give me the brass key.' }], source: { kind: 'user' } }))
      await idle

      expect(errors).toEqual([])
      expect(adapter.requests).toHaveLength(1)
      const outboundSystem = adapter.requests[0]!.messages
        .filter(m => m.role === 'system')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(outboundSystem).toContain('Keeper of the Belltower.')
      expect(outboundSystem).not.toContain('DeepSeek Harness')
      // Dynamic keyword World Info and MVU protocol rules ride in the trailing
      // user-role instruction so the leading system prefix stays KV-cacheable.
      const outboundTail = adapter.requests[0]!.messages
        .filter(m => m.role === 'user')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(outboundTail).toContain('brass key unlocks')
      expect(outboundTail).toContain('Emit _.add("gold"')

      // Durable MVU snapshot committed automatically
      const committed = agent.session.snapshotEvents().filter(e => e.type === 'tavern/state-committed')
      expect(committed).toHaveLength(1)
      expect((committed[0]!.data.variables as Record<string, unknown>)['gold']).toBe(8)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces owner-only auth, 15MB body cap (413), and SSRF protection on /api/tavern HTTP routes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-http-'))
    tempDirs.push(dir)
    const ctx = new Context()
    let mockPrincipalKind: 'owner' | 'guest' = 'guest'
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
    const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
      isAuthenticated: () => true,
      authenticateApi: () => undefined,
      authorizeConnect: () => undefined,
      authorizeIndex: () => true,
      authenticatedUrl: (u: string) => u,
    } satisfies Partial<MockBrowserAuth>)
    await ctx.plugin((inner) => {
      const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
      const guestPeer = service.createPeer({ principal: { kind: 'owner' } })
      Object.defineProperty(guestPeer, 'principal', { value: { kind: 'guest' }, enumerable: true })
      service.admit = () => ({ peer: mockPrincipalKind === 'owner' ? service.browserPeer : guestPeer })
    })

    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)

    const port = ctx.webServer.port!
    const callHttp = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }) }
            catch { resolve({ status: res.statusCode ?? 0, json: {} }) }
          })
        })
        req.on('error', reject)
        if (body !== undefined) req.write(body)
        req.end()
      })

    try {
      // Non-owner peer rejected with 403
      const guestRes = await callHttp('GET', '/api/tavern/health')
      expect(guestRes.status).toBe(403)

      // Owner accepted
      mockPrincipalKind = 'owner'
      const ownerRes = await callHttp('GET', '/api/tavern/health')
      expect(ownerRes.status).toBe(200)
      expect(ownerRes.json['mode']).toBe('pure-tavern-native')

      // SSRF rejected
      const ssrfRes = await callHttp(
        'POST',
        '/api/tavern/ai/assist',
        { 'content-type': 'application/json' },
        JSON.stringify({ input: 'hello', llmConfig: { baseUrl: 'http://169.254.169.254/latest' } }),
      )
      expect(ssrfRes.status).toBe(400)
      expect(ssrfRes.json['code']).toBe('SSRF_DISALLOWED')

      // Over-limit Content-Length rejected cleanly with 413
      const tooLarge = await callHttp(
        'POST',
        '/api/tavern/presets',
        { 'content-type': 'application/json', 'content-length': String(MAX_TAVERN_BODY_BYTES + 1024) },
        '{"name":"big"}',
      )
      expect(tooLarge.status).toBe(413)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a nested request field whose element is malformed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-http-nested-'))
    tempDirs.push(dir)
    const ctx = new Context()
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    // The routes require an owner connection; without this the handler never
    // runs and every request answers 404, which an earlier version of this test
    // accepted as "not a server error".
    type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
    const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
      isAuthenticated: () => true,
      authenticateApi: () => undefined,
      authorizeConnect: () => undefined,
      authorizeIndex: () => true,
      authenticatedUrl: (u: string) => u,
    } satisfies Partial<MockBrowserAuth>)
    await ctx.plugin((inner) => {
      const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
      service.admit = () => ({ peer: service.browserPeer })
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)

    const callHttp = makeHttpCaller(ctx.webServer.port!)

    try {
      // A prompt entry with a role outside the union is rejected rather than
      // stored as whatever the body happened to contain, and rather than
      // silently keeping the previous value under a 200.
      const badPrompts = await callHttp(
        'POST',
        '/api/tavern/presets',
        JSON.stringify({
          name: 'Bad prompts',
          prompts: [{ identifier: 'x', name: 'X', role: 'wizard', content: 'c', enabled: true }],
        }),
      )
      expect(badPrompts.status).toBe(400)
      expect(String(badPrompts.json['error'])).toContain('prompts')
      const listed = await callHttp('GET', '/api/tavern/presets')
      const stored = (listed.json['presets'] as { name: string; prompts?: unknown[] }[] | undefined)
        ?.find(p => p.name === 'Bad prompts')
      expect(stored).toBeUndefined()

      // A theme variable record holding a non-string value is rejected the same way.
      const badTheme = await callHttp(
        'POST',
        '/api/tavern/themes',
        JSON.stringify({ name: 'Bad theme', variables: { count: 5 } }),
      )
      expect(badTheme.status).toBe(400)
      expect(String(badTheme.json['error'])).toContain('variables')
      const themes = await callHttp('GET', '/api/tavern/themes')
      const storedTheme = (themes.json['themes'] as { name: string; variables?: unknown }[] | undefined)
        ?.find(t => t.name === 'Bad theme')
      expect(storedTheme).toBeUndefined()

      // A regex rule whose placement is not a number array is rejected too, and
      // the valid fields beside it do not make the request succeed.
      const badRule = await callHttp(
        'POST',
        '/api/tavern/regex',
        JSON.stringify({ scriptName: 'Bad rule', findRegex: '/x/g', placement: ['two'] }),
      )
      expect(badRule.status).toBe(400)
      expect(String(badRule.json['error'])).toContain('placement')

      // An absent field is not an invalid one: this request still succeeds.
      const goodRule = await callHttp(
        'POST',
        '/api/tavern/regex',
        JSON.stringify({ scriptName: 'Good rule', findRegex: '/x/g' }),
      )
      expect(goodRule.status).toBe(200)

      // A profile answer array with a missing field is rejected rather than
      // dropped, so the stored answers cannot silently stay as they were.
      const badProfile = await callHttp(
        'POST',
        '/api/tavern/profile',
        JSON.stringify({ rawAnswers: [{ id: 'a', topic: 't', question: 'q' }] }),
      )
      expect(badProfile.status).toBe(400)
      expect(String(badProfile.json['error'])).toContain('rawAnswers')

      // A World Info entry list holding a non-object is rejected rather than
      // coerced into an entry the caller did not send.
      const badBook = await callHttp(
        'POST',
        '/api/tavern/worldbooks',
        JSON.stringify({ name: 'Bad book', entries: ['not an entry'] }),
      )
      expect(badBook.status).toBe(400)
      expect(String(badBook.json['error'])).toContain('entries')

      // A script cursor move with a non-numeric index is rejected rather than
      // ignored, which would answer 200 while the cursor stayed where it was.
      const saved = await callHttp(
        'POST',
        '/api/tavern/scripts',
        JSON.stringify({ title: 'Cursor script', rawText: 'one\n\ntwo' }),
      )
      expect(saved.status).toBe(200)
      const scriptId = (saved.json['script'] as { id: string }).id
      const badCursor = await callHttp(
        'POST',
        `/api/tavern/scripts/${scriptId}/cursor`,
        JSON.stringify({ cursorIndex: 'three' }),
      )
      expect(badCursor.status).toBe(400)
      expect(String(badCursor.json['error'])).toContain('cursorIndex')

      // A well-formed cursor move still applies.
      const goodCursor = await callHttp(
        'POST',
        `/api/tavern/scripts/${scriptId}/cursor`,
        JSON.stringify({ cursorIndex: 1 }),
      )
      expect(goodCursor.status).toBe(200)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a session field whose shape is wrong instead of coercing or dropping it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-http-session-'))
    tempDirs.push(dir)
    const ctx = new Context()
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
    const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
      isAuthenticated: () => true,
      authenticateApi: () => undefined,
      authorizeConnect: () => undefined,
      authorizeIndex: () => true,
      authenticatedUrl: (u: string) => u,
    } satisfies Partial<MockBrowserAuth>)
    await ctx.plugin((inner) => {
      const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
      service.admit = () => ({ peer: service.browserPeer })
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)

    const sessionId = SessionId('field-shape')
    ctx.sessions.create(sessionId)
    const callHttp = makeHttpCaller(ctx.webServer.port!)
    const sessionPath = (resource: string): string => `/api/tavern/sessions/${sessionId}/${resource}`

    try {
      // A guides field that is not an array used to become an empty list, which
      // cleared every guide the session had and answered 200.
      const seeded = await callHttp(
        'PUT',
        sessionPath('guide'),
        JSON.stringify({ guides: [{ text: 'keep the prose terse', enabled: true }] }),
      )
      expect(seeded.status).toBe(200)
      const cleared = await callHttp('PUT', sessionPath('guide'), JSON.stringify({ guides: 'all of them' }))
      expect(cleared.status).toBe(400)
      expect(String(cleared.json['error'])).toContain('guides')
      const after = await callHttp('GET', sessionPath('guide'))
      expect((after.json['guides'] as { text: string }[]).map(g => g.text)).toEqual(['keep the prose terse'])

      // A guide element that is not an object is rejected rather than filtered out.
      const badElement = await callHttp('PUT', sessionPath('guide'), JSON.stringify({ guides: ['terse'] }))
      expect(badElement.status).toBe(400)

      // A cast alias list holding a non-string was coerced with String().
      const badAliases = await callHttp(
        'POST',
        sessionPath('cast'),
        JSON.stringify({ name: 'NPC', aliases: [{ a: 1 }] }),
      )
      expect(badAliases.status).toBe(400)
      expect(String(badAliases.json['error'])).toContain('aliases')

      // A memory kind outside the union is rejected rather than silently
      // downgraded to a note.
      const badKind = await callHttp(
        'POST',
        sessionPath('memories'),
        JSON.stringify({ title: 'T', content: 'c', kind: 'diary' }),
      )
      expect(badKind.status).toBe(400)
      expect(String(badKind.json['error'])).toContain('kind')

      // A well-formed write still succeeds.
      const goodMemory = await callHttp(
        'POST',
        sessionPath('memories'),
        JSON.stringify({ title: 'T', content: 'c', kind: 'pinned', pinned: true }),
      )
      expect(goodMemory.status).toBe(200)

      // An MVU commit carrying neither a script nor a variable tree used to fall
      // through both branches, leave the tree unchanged, and answer 200.
      const emptyCommit = await callHttp('POST', sessionPath('mvu'), JSON.stringify({}))
      expect(emptyCommit.status).toBe(400)
      expect(String(emptyCommit.json['error'])).toContain('script or variables')

      const badScript = await callHttp('POST', sessionPath('mvu'), JSON.stringify({ script: 42 }))
      expect(badScript.status).toBe(400)
      expect(String(badScript.json['error'])).toContain('script')

      const badVariables = await callHttp('POST', sessionPath('mvu'), JSON.stringify({ variables: ['a'] }))
      expect(badVariables.status).toBe(400)
      expect(String(badVariables.json['error'])).toContain('variables')

      // The client sends a script, and that still commits.
      const goodCommit = await callHttp(
        'POST',
        sessionPath('mvu'),
        JSON.stringify({ script: '<UpdateVariable>_.set("gold", 8)</UpdateVariable>' }),
      )
      expect(goodCommit.status).toBe(200)
      expect((goodCommit.json['variables'] as Record<string, unknown>)['gold']).toBe(8)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('evaluates scoped {{if}} blocks with SillyTavern truthiness and variable shorthands', () => {
    const ctx = { vars: { show: true, hide: false, hp: 0, name: 'Alice' }, description: 'A desc', scenario: '' }
    expect(expandDynamicMacros('{{if .show}}YES{{/if}}', ctx)).toBe('YES')
    expect(expandDynamicMacros('{{if .hide}}YES{{else}}NO{{/if}}', ctx)).toBe('NO')
    expect(expandDynamicMacros('{{if !.hide}}YES{{/if}}', ctx)).toBe('YES')
    expect(expandDynamicMacros('{{if .hp}}YES{{else}}ZERO{{/if}}', ctx)).toBe('ZERO')
    // A bare macro name resolves through the context.
    expect(expandDynamicMacros('{{if description}}HAS{{else}}NONE{{/if}}', ctx)).toBe('HAS')
    expect(expandDynamicMacros('{{if scenario}}HAS{{else}}NONE{{/if}}', ctx)).toBe('NONE')
    // Nested blocks resolve from the inside out.
    expect(expandDynamicMacros('{{if .show}}A{{if .hide}}B{{else}}C{{/if}}{{/if}}', ctx)).toBe('AC')
    // A condition may itself be a nested macro.
    expect(expandDynamicMacros('{{if {{getvar::show}}}}G{{/if}}', ctx)).toBe('G')
    expect(expandDynamicMacros('{{if {{getvar::hide}}}}G{{else}}H{{/if}}', ctx)).toBe('H')
    // `#` preserves the scoped body's whitespace; the plain form trims and dedents.
    expect(expandDynamicMacros('{{#if .show}}  keep  {{/if}}', ctx)).toBe('  keep  ')
    expect(expandDynamicMacros('{{if .show}}  trim  {{/if}}', ctx)).toBe('trim')
    // An unbalanced block is left as written rather than dropped.
    expect(expandDynamicMacros('{{if .show}}unbalanced', ctx)).toBe('{{if .show}}unbalanced')
    // A missing variable is falsy.
    expect(expandDynamicMacros('{{if .missing}}A{{else}}B{{/if}}', ctx)).toBe('B')
    // A global shorthand reads the global table.
    expect(expandDynamicMacros('{{if $flag}}ON{{else}}OFF{{/if}}', { globalVars: { flag: true } })).toBe('ON')
  })

  it('applies SillyTavern falsy values rather than JavaScript truthiness', () => {
    // The set is `isFalseBoolean` from SillyTavern's utils.js plus the empty string.
    for (const falsy of ['', 'false', '0', 'off', 'FALSE', ' Off ']) {
      expect(isTavernFalsy(falsy), `${JSON.stringify(falsy)} must be falsy`).toBe(true)
    }
    for (const truthy of ['1', 'true', 'yes', 'on', 'anything']) {
      expect(isTavernFalsy(truthy), `${JSON.stringify(truthy)} must be truthy`).toBe(false)
    }
    // SillyTavern's documentation lists `no` as falsy, but its implementation and
    // the {{if}} macro's own JSDoc do not; the code is authoritative.
    expect(isTavernFalsy('no')).toBe(false)
  })

  it('dedents a scoped body the way SillyTavern trims it', () => {
    // The first non-empty line sets the baseline; every line loses that much.
    expect(expandDynamicMacros('{{if .on}}\n    base\n    more\n{{/if}}', { vars: { on: true } }))
      .toBe('base\nmore')
    // A line indented less than the baseline loses all of its leading whitespace
    // rather than keeping a negative indent.
    expect(expandDynamicMacros('{{if .on}}\n    base\n  less\n{{/if}}', { vars: { on: true } }))
      .toBe('base\nless')
    expect(expandDynamicMacros('{{if .on}}\n  a\n b\n{{/if}}', { vars: { on: true } })).toBe('a\nb')
    // A body whose first non-empty line has no indentation only trims.
    expect(expandDynamicMacros('{{if .on}}\na\n b\n{{/if}}', { vars: { on: true } })).toBe('a\n b')
    // `#` preserves the body exactly.
    expect(expandDynamicMacros('{{#if .on}}\n    keep\n{{/if}}', { vars: { on: true } })).toBe('\n    keep\n')
  })

  it('never runs a macro in the unselected branch', () => {
    let randomCalls = 0
    const original = Math.random
    Math.random = () => { randomCalls += 1; return 0 }
    try {
      const out = expandDynamicMacros(
        '{{if .off}}{{random::a::b}}{{roll::1d20}}{{else}}safe{{/if}}',
        { vars: { off: false } },
      )
      expect(out).toBe('safe')
      expect(randomCalls).toBe(0)
    } finally {
      Math.random = original
    }
  })

  it('accepts both :: and comma separators for list macros', () => {
    const original = Math.random
    Math.random = () => 0
    try {
      expect(expandDynamicMacros('{{random::a::b::c}}', {})).toBe('a')
      expect(expandDynamicMacros('{{random::a,b,c}}', {})).toBe('a')
      expect(expandDynamicMacros('{{pick::x::y}}', {})).toBe('x')
    } finally {
      Math.random = original
    }
  })

  it('resolves deeply nested conditional blocks in linear time', () => {
    // Re-scanning for the innermost block each pass made nesting cubic: 100 levels
    // took about a second and 500 levels did not finish. A card that nests
    // conditionals must not be able to stall prompt assembly.
    for (const depth of [100, 500]) {
      const tpl = '{{if .on}}'.repeat(depth) + 'X' + '{{/if}}'.repeat(depth)
      const started = Date.now()
      expect(expandDynamicMacros(tpl, { vars: { on: true } })).toBe('X')
      expect(Date.now() - started, `depth ${depth} must stay under 2s`).toBeLessThan(2000)
    }
  })

  it('keeps an unclosed conditional literal without disabling the blocks that paired', () => {
    // A trailing typo must not disable working conditionals earlier in the same
    // template; the earlier resolver fell back to the whole text instead.
    expect(expandDynamicMacros('{{if .on}}unclosed', { vars: { on: true } }))
      .toBe('{{if .on}}unclosed')
    expect(expandDynamicMacros('{{if .on}}a{{/if}}{{if .on}}b', { vars: { on: true } }))
      .toBe('a{{if .on}}b')
    expect(expandDynamicMacros('{{if .b}}B {{if .a}}A{{/if}}', { vars: { a: true, b: false } }))
      .toBe('{{if .b}}B {{if .a}}A{{/if}}')
  })

  it('refuses a World Info keyword whose regex can backtrack catastrophically', () => {
    const entry = (keys: readonly string[]): TavernWorldInfoEntry => ({
      id: 'e1',
      comment: 'Evil key',
      keys,
      secondaryKeys: [],
      content: 'Never activated.',
      enabled: true,
      constant: false,
      selective: false,
      selectiveLogic: 0,
      order: 100,
      depth: 4,
      position: 'before_char',
      role: 'system',
      probability: 100,
    })
    const message = 'a'.repeat(30) + 'b'
    // The keyword never matches, so the entry stays inactive instead of stalling.
    for (const key of ['/(a+)+b/', '/(a+){2,}b/']) {
      const result = evaluateWorldInfo({ entries: [entry([key])], messages: [message] })
      expect(result.activatedIds).toEqual([])
    }
    // An ordinary regex keyword still matches.
    const ok = evaluateWorldInfo({ entries: [entry(['/l{2,}tern/'])], messages: ['the llltern'] })
    expect(ok.activatedIds).toEqual(['e1'])
  })

  it('keeps every variable when a macro assignment commits on top of an existing commit', () => {
    // The floor's own commit lands before the macro assignment, so truncating the
    // projection at that floor would drop variables the assignment never touched.
    const events: SessionEvent[] = [
      { seq: SessionSeq(1), type: 'tavern/card-bound', time: 1, data: { cardId: 'c', cardName: 'A', greetings: ['g'], initialGreetingIndex: 0 } },
      { seq: SessionSeq(2), type: 'assistant/message', time: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'x' }], source: { provider: 'm', model: 'm' } }), stream: [] } },
      { seq: SessionSeq(3), type: 'tavern/state-committed', time: 3, data: { targetSeq: SessionSeq(2), variables: { gold: 8 }, summary: 's', changes: [] } },
    ]
    const commit = computeMacroVarOpsCommit(events, [], 0, [{ op: 'set', path: 'counter', value: 1 }])
    expect(commit?.nextVariables).toEqual({ gold: 8, counter: 1 })
  })

  it('never writes a global shorthand into the session variable tree', () => {
    // There is no cross-session store to commit a global write into, so an
    // assignment through `$` would land in the local tree and change what the
    // next read of `$name` returns. Reads still work.
    const ops = (tpl: string): readonly unknown[] => {
      const varOps: MvuCommand[] = []
      expandDynamicMacros(tpl, { globalVars: {}, varOps })
      return varOps
    }
    expect(ops('{{$g = 7}}')).toEqual([])
    expect(ops('{{$g++}}')).toEqual([])
    expect(expandDynamicMacros('{{$g}}', { globalVars: { g: 'G' } })).toBe('G')
    expect(ops('{{.x = 1}}')).toEqual([{ op: 'set', path: 'x', value: 1 }])
  })

  it('keeps a shorthand carrying an operator SillyTavern does not define literal', () => {
    // The upstream lexer defines fifteen operators; `&&=` and a bare `|` are not
    // among them, so they must not parse and then silently emit nothing.
    expect(expandDynamicMacros('{{.a &&= 5}}', { vars: { a: 1 } })).toBe('{{.a &&= 5}}')
    expect(expandDynamicMacros('{{.a | f}}', { vars: { a: 1 } })).toBe('{{.a | f}}')
    // The fifteen that are defined still evaluate.
    expect(expandDynamicMacros('{{.a == 1}}', { vars: { a: 1 } })).toBe('true')
    expect(expandDynamicMacros('{{.a++}}', { vars: { a: 1 } })).toBe('2')
  })

  it('keeps an escaped conditional block literal', () => {
    // A prompt that teaches the syntax must be able to show a conditional without
    // the example resolving; the block scanner matched an escaped opener and ate
    // the body, leaving only the backslash.
    const B = String.fromCharCode(92)
    expect(expandDynamicMacros(`${B}{{#if .x}}LITERAL${B}{{/if}}`, { vars: { x: false } }))
      .toBe('{{#if .x}}LITERAL{{/if}}')
    expect(expandDynamicMacros(`prose ${B}{{if .x}}lit${B}{{/if}} tail`, { vars: { x: false } }))
      .toBe('prose {{if .x}}lit{{/if}} tail')
    // An unescaped block still resolves.
    expect(expandDynamicMacros('{{if .x}}real{{/if}}', { vars: { x: false } })).toBe('')
  })

  it('bounds a space or newline run so one macro cannot fill a prompt', () => {
    expect(expandDynamicMacros('{{space::99999}}', {}).length).toBeLessThanOrEqual(4096)
    expect(expandDynamicMacros('{{newline::99999}}', {}).length).toBeLessThanOrEqual(4096)
    expect(expandDynamicMacros('{{space::3}}', {})).toBe('   ')
  })

  it('reports the local date, not the UTC one', () => {
    // `toISOString()` reads a day off near midnight in non-UTC zones; `{{date}}`
    // and `{{time}}` must both format the local calendar date/time regardless of host TZ.
    const pad = (n: number): string => String(n).padStart(2, '0')
    for (const iso of ['2026-12-10T01:30:00+08:00', '2026-12-09T23:30:00-08:00']) {
      const now = new Date(iso)
      const expected = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
      expect(expandDynamicMacros('{{date}} {{time}}', { now })).toBe(expected)
    }
  })

  it('parses a bare-key object literal in an MVU assignment', () => {
    // Model-written commands use `{sword: 1}`, which JSON.parse rejects; without
    // quoting the keys the value landed as its own source text.
    const cmds = parseInlineMvuCommands('<UpdateVariable>_.set("inv", {sword:1,shield:2})</UpdateVariable>')
    expect(cmds[0]?.value).toEqual({ sword: 1, shield: 2 })
    const nested = parseInlineMvuCommands('<UpdateVariable>_.set("o", {a:{b:1}})</UpdateVariable>')
    expect(nested[0]?.value).toEqual({ a: { b: 1 } })
  })

  it('keeps an @media rule that has no url() reference', () => {
    // The prelude check was a character class containing u, r, and l, so every
    // @media rule matched it and was dropped whole.
    expect(sanitizeTavernCss('@media screen { .a { color: red; } }', '.scope')).toContain('@media screen')
    expect(sanitizeTavernCss('@media (min-width:600px) { .a { color: red; } }', '.scope'))
      .toContain('@media (min-width:600px)')
    // A url() reference is still refused.
    expect(sanitizeTavernCss('@media screen { .a { background: url(http://x); } }', '.scope')).toBe('')
  })

  it('drops an elapsed World Info timed window instead of carrying it forward', () => {
    const entry: TavernWorldInfoEntry = {
      id: 'e1', comment: 'S', keys: ['lantern'], secondaryKeys: [], content: 'C', enabled: true,
      constant: false, selective: false, selectiveLogic: 0, order: 100, depth: 4,
      position: 'before_char', role: 'system', probability: 100, sticky: 2,
    }
    let state = evaluateWorldInfo({ entries: [entry], messages: ['lantern'] }).nextTimedState
    expect(Object.keys(state.entries)).toEqual(['e1'])
    for (let i = 0; i < 50; i++) {
      state = evaluateWorldInfo({ entries: [entry], messages: ['nothing'], timedState: state }).nextTimedState
    }
    // The state is written to the session log every turn, so an elapsed window
    // left in it grew the log without bound.
    expect(state.entries).toEqual({})
  })

  it('rejects a negative tunable instead of silently changing what it means', () => {
    expect(() => ConfigSchema({ memoryTopN: -1 })).toThrow()
    expect(() => ConfigSchema({ diceLimit: 0 })).toThrow()
    expect(() => ConfigSchema({ continueTailChars: -100 })).toThrow()
    expect(ConfigSchema({}).memoryTopN).toBe(DEFAULT_TAVERN_CONFIG.memoryTopN)
  })

  it('expands a macro that follows an unbalanced opener', () => {
    // One malformed `{{` must not stop every well-formed macro after it.
    expect(expandDynamicMacros('{{roll::{{x}} then {{char}}', { charName: 'Aria' }))
      .toBe('{{roll::{{x}} then Aria')
    expect(expandDynamicMacros('before {{char}} and {{broken', { charName: 'Aria' }))
      .toBe('before Aria and {{broken')
    expect(expandDynamicMacros('a {{unclosed', { charName: 'Aria' })).toBe('a {{unclosed')
  })

  it('implements SillyTavern variable macros as MVU commands', () => {
    const vars = { n: 5, s: 'x', obj: { hp: 10 } }
    const run = (tpl: string): { text: string; varOps: readonly unknown[] } => {
      const varOps: MvuCommand[] = []
      return { text: expandDynamicMacros(tpl, { vars, varOps }), varOps }
    }
    // Assignments produce commands rather than editing the snapshot.
    expect(run('{{setvar::x::1}}')).toEqual({ text: '', varOps: [{ op: 'set', path: 'x', value: 1 }] })
    expect(run('{{addvar::n::3}}')).toEqual({ text: '', varOps: [{ op: 'set', path: 'n', value: 8 }] })
    expect(run('{{addvar::s::yz}}')).toEqual({ text: '', varOps: [{ op: 'set', path: 's', value: 'xyz' }] })
    expect(run('{{incvar::n}}')).toEqual({ text: '6', varOps: [{ op: 'set', path: 'n', value: 6 }] })
    expect(run('{{decvar::n}}')).toEqual({ text: '4', varOps: [{ op: 'set', path: 'n', value: 4 }] })
    expect(run('{{deletevar::n}}')).toEqual({ text: '', varOps: [{ op: 'remove', path: 'n' }] })
    expect(run('{{setvarkey::obj::mp::3}}')).toEqual({ text: '', varOps: [{ op: 'set', path: 'obj.mp', value: 3 }] })
    // Reads answer from the tree.
    expect(run('{{hasvar::n}}').text).toBe('true')
    expect(run('{{hasvar::nope}}').text).toBe('false')
    expect(run('{{getvarkey::obj::hp}}').text).toBe('10')
  })

  it('does not run queued background work after the runner is stopped', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('bg-stop'))
    // A bound card is what lets candidate generation reach its event writes;
    // without it the job returns before appending anything.
    session.append('tavern/card-bound', {
      cardId: 'c1',
      cardName: 'Aria',
      greetings: ['Hello'],
      initialGreetingIndex: 0,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Continue the scene.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const runner = new TavernBackgroundRunner(ctx, undefined as never, DEFAULT_TAVERN_CONFIG)

    // Two jobs are queued before stop() clears the map. The queue keeps running
    // after that, so each queued item re-checks; only the enqueue entry point
    // used to, which let waiting work append to a disposed session.
    const queued = Promise.all([
      runner.generateCandidates(session),
      runner.generateCandidates(session),
    ])
    runner.stop()
    await queued

    const events = session.snapshotEvents()
    expect(events.some(e => e.type === 'tavern/background-status')).toBe(false)
    await ctx.fiber.dispose()
  })

  it('releases the settlement wait timer once the pending work settles', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('bg-timer'))
    const runner = new TavernBackgroundRunner(ctx, undefined as never, {
      ...DEFAULT_TAVERN_CONFIG,
      settlementWaitMs: 60_000,
    })
    // Nothing is pending, so the wait returns at once. With no clearTimeout the
    // minute-long timer stayed armed on every step.
    const started = Date.now()
    await runner.waitForSettlement(session.id)
    expect(Date.now() - started).toBeLessThan(1000)
    runner.stop()
    await ctx.fiber.dispose()
  })
})
