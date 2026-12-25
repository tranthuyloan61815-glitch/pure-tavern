/**
 * The `/api/tavern` HTTP surface: every route group, its happy path, and each
 * refusal. This is the wire boundary, so a route that answers 200 while dropping
 * a field is a defect these tests are built to catch.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'
import { MAX_TAVERN_BODY_BYTES } from '../src/http-routes.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '生成文本' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '生成文本' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One response from the running server. */
interface Res {
  readonly status: number
  readonly json: Record<string, unknown>
  readonly text: string
}

/** A booted server with an owner connection and an optional workspace service. */
interface Rig {
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>
  readonly sessionId: string
  readonly workspaces: Map<WorkspaceId, Workspace & { title: string }>
}

/**
 * Boot a server with the routes mounted.
 * @param options - Which optional services to provide.
 * @returns The rig.
 */
async function boot(options: {
  readonly withWorkspaces?: boolean
  readonly withDefaultModel?: boolean
} = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-http-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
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

  const workspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  let wsSeq = 0
  if (options.withWorkspaces === true) {
    ctx.provide('workspaceRegistry', {
      list: () => [...workspaces.values()],
      get: (id: WorkspaceId) => workspaces.get(id),
      create: async (path: string, title = 'scenario') => {
        const id = WorkspaceId(`ws-${++wsSeq}`)
        const ws: Workspace & { title: string } = {
          id, path, title, sessionIds: [],
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          setTitle: async (next: string) => { ws.title = next },
          attachSession: async () => {},
          insertSessionBefore: async () => {},
          detachSession: async () => {},
          status: async () => 'ok',
        }
        workspaces.set(id, ws)
        return ws
      },
      delete: async (id: WorkspaceId) => workspaces.delete(id),
    } as never)
    ctx.provide('workspaceController', { scenariosDirectory: join(dir, 'scenarios') } as never)
  }

  if (options.withDefaultModel === true) {
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    } as never)
  }

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const sessionId = 'sess-http'
  ctx.sessions.create(SessionId(sessionId))

  const port = ctx.webServer.port!
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const serialized: string | Uint8Array | undefined = body === undefined
        ? undefined
        : typeof body === 'string' || body instanceof Uint8Array
          ? body
          : JSON.stringify(body)
      const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers }
      if (serialized !== undefined) {
        h['content-type'] = h['content-type'] ?? 'application/json'
        // An explicit header wins, so a test can declare a length the body does
        // not carry.
        h['content-length'] = h['content-length'] || String(typeof serialized === 'string' ? Buffer.byteLength(serialized) : serialized.byteLength)
      }
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: h }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try { json = JSON.parse(text || '{}') as Record<string, unknown> } catch { json = {} }
          resolve({ status: res.statusCode ?? 0, json, text })
        })
      })
      req.on('error', reject)
      if (serialized !== undefined) req.write(serialized)
      req.end()
    })
  return { call, sessionId, workspaces }
}

describe('request envelope', () => {
  it('answers a malformed percent escape, an unknown route, and a non-object body', async () => {
    const { call } = await boot()
    expect((await call('GET', '/api/tavern/cards/%E0%A4%A')).status).toBe(400)
    expect((await call('GET', '/api/tavern/no-such-route')).status).toBe(404)
    expect((await call('POST', '/api/tavern/presets', '[1,2]')).status).toBe(400)
    expect((await call('POST', '/api/tavern/presets', 'not json')).status).toBe(400)
    // An empty body is an empty object, which is a valid request.
    expect((await call('POST', '/api/tavern/presets', '')).status).toBe(200)
  })

  it('refuses a body whose declared length exceeds the cap', async () => {
    const { call } = await boot()
    const res = await call('POST', '/api/tavern/presets', '{"name":"x"}', {
      'content-length': String(MAX_TAVERN_BODY_BYTES + 1024),
    })
    expect(res.status).toBe(413)
    expect(res.json['code']).toBe('PAYLOAD_TOO_LARGE')
  })

  it('refuses a body that grows past the cap while streaming', async () => {
    const { call } = await boot()
    // A body that is genuinely over the cap, read without a declared length.
    const over = JSON.stringify({ name: 'x'.repeat(MAX_TAVERN_BODY_BYTES + 100) })
    expect(Buffer.byteLength(over)).toBeGreaterThan(MAX_TAVERN_BODY_BYTES)
    const res = await call('POST', '/api/tavern/presets', over)
    expect(res.status).toBe(413)
  })
})

describe('scenarios', () => {
  it('refuses a blank title, an unavailable registry, and a name conflict', async () => {
    const bare = await boot()
    expect((await bare.call('POST', '/api/tavern/scenarios', { title: '   ' })).status).toBe(400)
    // No workspace service at all.
    expect((await bare.call('POST', '/api/tavern/scenarios', { title: '名' })).status).toBe(503)

    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    expect(created.status).toBe(201)
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    // A second scenario under the same title conflicts.
    expect((await rig.call('POST', '/api/tavern/scenarios', { title: '剧本' })).status).toBe(409)

    // An update with a blank title is refused, and a conflicting rename too.
    expect((await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { title: '  ' })).status).toBe(400)
    await rig.call('POST', '/api/tavern/scenarios', { title: '另一个' })
    expect((await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { title: '另一个' })).status).toBe(409)
  })

  it('renames a live workspace, lists with its title, and drops a stale row', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '原名', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const renamed = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { title: '新名' })
    expect(renamed.status).toBe(200)
    expect((renamed.json['scenario'] as { title: string }).title).toBe('新名')

    const listed = await rig.call('GET', '/api/tavern/scenarios')
    expect((listed.json['scenarios'] as { title: string }[]).map(s => s.title)).toEqual(['新名'])

    // Dropping the workspace makes the row stale, so the listing removes it.
    rig.workspaces.clear()
    const after = await rig.call('GET', '/api/tavern/scenarios')
    expect(after.json['scenarios']).toEqual([])
  })

  it('reads one scenario, reports a missing one, and deletes with the workspace', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const read = await rig.call('GET', `/api/tavern/scenarios/${workspaceId}`)
    expect((read.json['scenario'] as { title: string }).title).toBe('剧本')
    expect((await rig.call('GET', '/api/tavern/scenarios/no-such-ws')).status).toBe(404)

    const deleted = await rig.call('DELETE', `/api/tavern/scenarios/${workspaceId}?deleteWorkspace=1`)
    expect(deleted.status).toBe(200)
    expect(deleted.json['deleted']).toBe(true)
    expect((await rig.call('DELETE', `/api/tavern/scenarios/${workspaceId}`)).status).toBe(404)
  })

  it('imports an inline script body into the scenario it creates', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '带正文', rawScriptText: '第一幕\n\n第二幕', scriptTitle: '正文标题',
    })
    const scenario = created.json['scenario'] as { scriptId?: string }
    expect(scenario.scriptId).toBeTruthy()
    const scripts = await rig.call('GET', '/api/tavern/scripts')
    expect((scripts.json['scripts'] as { title: string }[]).some(s => s.title === '正文标题')).toBe(true)
  })

  it('updates a scenario whose workspace is gone but whose row survives', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '原' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    rig.workspaces.clear()

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { synopsis: '改' })
    expect(updated.status).toBe(200)
    expect((updated.json['scenario'] as { synopsis: string }).synopsis).toBe('改')
  })
})

describe('cards', () => {
  it('imports from a JSON body, a base64 payload, and a wrapped card object', async () => {
    const { call } = await boot()
    const plain = await call('POST', '/api/tavern/cards/import', {
      filename: 'a.json',
      card: { name: '甲', first_mes: 'a' },
    })
    expect(plain.status).toBe(200)
    expect((plain.json['card'] as { name: string }).name).toBe('甲')

    const encoded = await call('POST', '/api/tavern/cards/import', {
      filename: 'b.json',
      base64: `data:application/json;base64,${Buffer.from(JSON.stringify({ name: '乙', first_mes: 'b' })).toString('base64')}`,
    })
    expect((encoded.json['card'] as { name: string }).name).toBe('乙')

    // A body that is the card itself.
    const whole = await call('POST', '/api/tavern/cards/import', { name: '丙', first_mes: 'c' })
    expect((whole.json['card'] as { name: string }).name).toBe('丙')
  })

  it('imports an octet-stream body under a chosen id', async () => {
    const { call } = await boot()
    const res = await call(
      'POST',
      '/api/tavern/cards/import?filename=x.json',
      JSON.stringify({ name: '流式', first_mes: 'a' }),
      { 'content-type': 'application/octet-stream' },
    )
    expect(res.status).toBe(200)
    expect((res.json['card'] as { name: string }).name).toBe('流式')
  })

  it('reads, deletes, and restores a card, and reports each miss', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/cards/import', { card: { name: '甲', first_mes: '原版' } })
    const cardId = (created.json['card'] as { cardId: string }).cardId

    expect((await call('GET', `/api/tavern/cards/${cardId}`)).status).toBe(200)
    expect((await call('GET', '/api/tavern/cards/no-such-card')).status).toBe(404)
    // A JSON import has no avatar file.
    expect((await call('GET', `/api/tavern/cards/${cardId}/avatar`)).status).toBe(404)

    const restored = await call('POST', `/api/tavern/cards/${cardId}/restore`)
    expect(restored.status).toBe(200)
    expect((await call('POST', '/api/tavern/cards/no-such-card/restore')).status).toBe(404)

    expect((await call('DELETE', `/api/tavern/cards/${cardId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/cards/${cardId}`)).status).toBe(404)
  })

  it('patches a card and rejects malformed fields, blank greetings, and unknown ids', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/cards/import', {
      card: { name: '甲', first_mes: '原版', description: '旧描述', tags: ['旧'] },
    })
    const cardId = (created.json['card'] as { cardId: string }).cardId

    const patched = await call('PATCH', `/api/tavern/cards/${cardId}`, {
      name: '新甲', creator: '作者', tags: ['奇幻', '冒险'], greetings: ['新开场', '  ', '第二开场'],
      description: '新描述', personality: '新性格', scenario: '新场景',
      system_prompt: '系统', post_history_instructions: '历史', mes_example: '示例',
      creator_notes: '备注',
    })
    expect(patched.status).toBe(200)
    const card = patched.json['card'] as { name: string; tags: string[]; greetings: string[]; data: Record<string, unknown> }
    expect(card.name).toBe('新甲')
    expect(card.tags).toEqual(['奇幻', '冒险'])
    expect(card.greetings).toEqual(['新开场', '第二开场'])
    expect(card.data['description']).toBe('新描述')
    expect(card.data['first_mes']).toBe('新开场')
    expect(card.data['creator_notes']).toBe('备注')

    const partial = await call('PATCH', `/api/tavern/cards/${cardId}`, { description: '只改描述' })
    expect(partial.status).toBe(200)
    const partialCard = partial.json['card'] as { name: string; tags: string[]; greetings: string[]; data: Record<string, unknown> }
    expect(partialCard.name).toBe('新甲')
    expect(partialCard.tags).toEqual(['奇幻', '冒险'])
    expect(partialCard.greetings).toEqual(['新开场', '第二开场'])
    expect(partialCard.data['description']).toBe('只改描述')
    expect(partialCard.data['creator_notes']).toBe('备注')

    expect((await call('PATCH', `/api/tavern/cards/${cardId}`, { greetings: ['   ', ''] })).status).toBe(400)
    expect((await call('PATCH', '/api/tavern/cards/no-such-card', { name: 'x' })).status).toBe(404)
    expect((await call('PATCH', `/api/tavern/cards/${cardId}`, 'not json')).status).toBe(400)
    for (const [field, value] of [['name', 7], ['tags', [1]], ['greetings', 'x'], ['description', false]] as Array<[string, unknown]>) {
      const res = await call('PATCH', `/api/tavern/cards/${cardId}`, { [field]: value })
      expect(res.status, field).toBe(400)
    }
  })
})

describe('presets, world books, regex, themes, quick replies', () => {
  it('round-trips a preset with sampling, prompts, and deletes it', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/presets', {
      name: '预设',
      isDefault: true,
      sampling: { temperature: 0.7, topP: 0.9, maxTokens: 512, presencePenalty: 0.3, frequencyPenalty: -0.4, stop: ['END'] },
      promptOrder: ['main'],
      prompts: [{
        identifier: 'main', name: 'Main', role: 'system', content: '正文', enabled: true,
        marker: false, injectionPosition: 1, injectionDepth: 2, injectionOrder: 3, forbidOverrides: true,
      }],
      wiDepth: 3,
      wiScanDepth: 5,
      wiRecursive: false,
    })
    expect(created.status).toBe(200)
    const preset = created.json['preset'] as { id: string; sampling: Record<string, unknown>; prompts: unknown[] }
    expect(preset.sampling).toMatchObject({ temperature: 0.7, topP: 0.9, maxTokens: 512, presencePenalty: 0.3, frequencyPenalty: -0.4 })
    expect(created.json['preset']).toMatchObject({ wiDepth: 3, wiScanDepth: 5, wiRecursive: false })
    expect(preset.prompts).toHaveLength(1)

    expect((await call('DELETE', `/api/tavern/presets/${preset.id}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/presets/${preset.id}`)).status).toBe(404)
  })

  it('rejects every malformed preset field the readers cannot accept', async () => {
    const { call } = await boot()
    const cases: Array<[string, unknown]> = [
      ['isDefault', 'yes'],
      ['promptOrder', [1, 2]],
      ['prompts', [{ identifier: 'x' }]],
      ['prompts', [{ identifier: 'x', name: 'X', role: 'wizard', content: 'c', enabled: true }]],
      ['wiScanDepth', 'deep'],
      ['wiDepth', 'deep'],
      ['wiRecursive', 1],
    ]
    for (const [field, value] of cases) {
      const res = await call('POST', '/api/tavern/presets', { name: 'p', [field]: value })
      expect(res.status, field).toBe(400)
      expect(String(res.json['error']), field).toContain(field)
    }
  })

  it('round-trips a world book and rejects a malformed entry list', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/worldbooks', {
      name: '设定', description: '简介', enabled: false,
      entries: [{ comment: 'c', keys: ['k'], content: '正文' }],
    })
    expect(created.status).toBe(200)
    const bookId = (created.json['book'] as { id: string }).id
    expect((await call('DELETE', `/api/tavern/worldbooks/${bookId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/worldbooks/${bookId}`)).status).toBe(404)

    const bad = await call('POST', '/api/tavern/worldbooks', { name: 'x', entries: ['not an entry'] })
    expect(bad.status).toBe(400)
    expect(String(bad.json['error'])).toContain('entries')
    const badEnabled = await call('POST', '/api/tavern/worldbooks', { name: 'x', enabled: 'yes' })
    expect(badEnabled.status).toBe(400)
  })

  it('round-trips a regex rule and refuses one with no pattern', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y',
      trimStrings: ['a'], placement: [1, 2], disabled: true, markdownOnly: false,
      promptOnly: true, runOnEdit: false, minDepth: 1, maxDepth: 9, cardId: 'card-1',
    })
    expect(created.status).toBe(200)
    const ruleId = (created.json['rule'] as { id: string }).id
    expect((await call('DELETE', `/api/tavern/regex/${ruleId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/regex/${ruleId}`)).status).toBe(404)

    expect((await call('POST', '/api/tavern/regex', { scriptName: '空' })).status).toBe(400)
    // A card-scoped listing reads the query parameter.
    const scoped = await call('GET', '/api/tavern/regex?cardId=card-1')
    expect(scoped.status).toBe(200)
  })

  it('round-trips a theme and a quick reply, rejecting a bad field on each', async () => {
    const { call } = await boot()
    const theme = await call('POST', '/api/tavern/themes', {
      name: '主题', active: true, customCss: '.a{}', variables: { a: 'b' }, mode: 'light',
    })
    expect(theme.status).toBe(200)
    const themeId = (theme.json['theme'] as { id: string }).id
    expect((theme.json['theme'] as { mode: string }).mode).toBe('light')
    const dark = await call('POST', '/api/tavern/themes', { id: themeId, name: '主题', mode: 'dark' })
    expect((dark.json['theme'] as { mode: string }).mode).toBe('dark')
    // An unknown mode is refused instead of silently kept.
    const badMode = await call('POST', '/api/tavern/themes', { name: 'x', mode: 'neon' })
    expect(badMode.status).toBe(400)
    expect(String(badMode.json['error'])).toContain('mode')
    expect((await call('DELETE', `/api/tavern/themes/${themeId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/themes/${themeId}`)).status).toBe(404)
    expect((await call('POST', '/api/tavern/themes', { name: 'x', variables: { a: 1 } })).status).toBe(400)
    expect((await call('POST', '/api/tavern/themes', { name: 'x', active: 'yes' })).status).toBe(400)

    const qr = await call('POST', '/api/tavern/quick-replies', {
      label: '快捷', message: 'm', executeOnClick: false, order: 5,
    })
    expect(qr.status).toBe(200)
    const qrId = (qr.json['quickReply'] as { id: string }).id
    expect((await call('DELETE', `/api/tavern/quick-replies/${qrId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/quick-replies/${qrId}`)).status).toBe(404)
    expect((await call('POST', '/api/tavern/quick-replies', { label: 'x', message: 'm', order: 'first' })).status).toBe(400)
  })
})

describe('scripts and profile', () => {
  it('imports a script, moves its cursor, and refuses an unknown script', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/scripts', { title: '剧本', rawText: '正文', boundCardId: 'card-1' })
    const scriptId = (created.json['script'] as { id: string }).id

    const moved = await call('POST', `/api/tavern/scripts/${scriptId}/cursor`, { cursorIndex: 0, boundCardId: null })
    expect(moved.status).toBe(200)
    expect((moved.json['script'] as { boundCardId?: string }).boundCardId).toBeUndefined()
    expect((await call('POST', '/api/tavern/scripts/no-such-script/cursor', { cursorIndex: 1 })).status).toBe(404)
  })

  it('renames a script, refuses a blank or unknown title target, and deletes it', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/scripts', { title: '剧本', rawText: '正文' })
    const scriptId = (created.json['script'] as { id: string }).id

    const renamed = await call('PATCH', `/api/tavern/scripts/${scriptId}`, { title: '  新标题  ' })
    expect(renamed.status).toBe(200)
    expect((renamed.json['script'] as { title: string }).title).toBe('  新标题  ')
    expect((await call('PATCH', `/api/tavern/scripts/${scriptId}`, { title: '   ' })).status).toBe(400)
    expect((await call('PATCH', `/api/tavern/scripts/${scriptId}`, {})).status).toBe(400)
    expect((await call('PATCH', '/api/tavern/scripts/no-such-script', { title: 'x' })).status).toBe(404)
    expect((await call('PATCH', `/api/tavern/scripts/${scriptId}`, 'not json')).status).toBe(400)
    expect((await call('PATCH', `/api/tavern/scripts/${scriptId}`, '')).status).toBe(400)

    expect((await call('DELETE', `/api/tavern/scripts/${scriptId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/scripts/${scriptId}`)).status).toBe(404)
  })

  it('reads and updates the user profile, rejecting a malformed answer list', async () => {
    const { call } = await boot()
    expect((await call('GET', '/api/tavern/profile')).status).toBe(200)

    const updated = await call('POST', '/api/tavern/profile', {
      draftText: '草稿', confirmedText: '确认', confirm: true, defaultEnabledNewGames: true,
      rawAnswers: [{ id: 'a', topic: 't', question: 'q', answer: 'a', createdAt: 1 }],
    })
    expect(updated.status).toBe(200)
    expect((updated.json['profile'] as { confirmedText: string }).confirmedText).toBe('确认')

    const bad = await call('POST', '/api/tavern/profile', { rawAnswers: [{ id: 'a' }] })
    expect(bad.status).toBe(400)
    expect(String(bad.json['error'])).toContain('rawAnswers')
    expect((await call('POST', '/api/tavern/profile', { confirm: 'yes' })).status).toBe(400)
  })
})

describe('session resources', () => {
  it('reads MVU, background, and player name, and reports a missing session', async () => {
    const { call, sessionId } = await boot()
    expect((await call('GET', `/api/tavern/sessions/${sessionId}/mvu`)).status).toBe(200)
    expect((await call('GET', `/api/tavern/sessions/${sessionId}/background`)).status).toBe(200)
    expect((await call('GET', `/api/tavern/sessions/${sessionId}/player-name`)).status).toBe(200)
    expect((await call('GET', '/api/tavern/sessions/no-such-session/mvu')).status).toBe(404)
    expect((await call('GET', '/api/tavern/sessions/no-such-session/background')).status).toBe(404)
    expect((await call('GET', '/api/tavern/sessions/no-such-session/player-name')).status).toBe(404)
  })

  it('sets the player name and refuses a blank one', async () => {
    const { call, sessionId } = await boot()
    const set = await call('PUT', `/api/tavern/sessions/${sessionId}/player-name`, { userName: ' 旅人 ' })
    expect(set.status).toBe(200)
    expect(set.json['userName']).toBe('旅人')
    expect((await call('PUT', `/api/tavern/sessions/${sessionId}/player-name`, { userName: '   ' })).status).toBe(400)
    // A PATCH reaches the same handler.
    expect((await call('PATCH', `/api/tavern/sessions/${sessionId}/player-name`, { userName: '新' })).status).toBe(200)
  })

  it('reads and writes memories and cast', async () => {
    const { call, sessionId } = await boot()
    const memory = await call('POST', `/api/tavern/sessions/${sessionId}/memories`, {
      kind: 'pinned', title: 'T', content: 'c', pinned: true,
    })
    expect(memory.status).toBe(200)
    const memoryId = (memory.json['memory'] as { id: string }).id
    expect((await call('GET', `/api/tavern/sessions/${sessionId}/memories`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/sessions/${sessionId}/memories/${memoryId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/tavern/sessions/${sessionId}/memories/${memoryId}`)).status).toBe(404)

    const cast = await call('POST', `/api/tavern/sessions/${sessionId}/cast`, {
      name: '守钟人', aliases: ['钟'], roleSummary: '看守',
    })
    expect(cast.status).toBe(200)
    expect((await call('GET', `/api/tavern/sessions/${sessionId}/cast`)).status).toBe(200)
  })

  it('replaces the guides and refuses a malformed list', async () => {
    const { call, sessionId } = await boot()
    const seeded = await call('PUT', `/api/tavern/sessions/${sessionId}/guide`, {
      guides: [{ text: '保持克制', enabled: true }],
    })
    expect(seeded.status).toBe(200)

    const bad = await call('PUT', `/api/tavern/sessions/${sessionId}/guide`, { guides: 'all' })
    expect(bad.status).toBe(400)
    const badElement = await call('PUT', `/api/tavern/sessions/${sessionId}/guide`, { guides: ['terse'] })
    expect(badElement.status).toBe(400)
    const after = await call('GET', `/api/tavern/sessions/${sessionId}/guide`)
    expect((after.json['guides'] as { text: string }[]).map(g => g.text)).toEqual(['保持克制'])
  })

  it('records the session settings and reads them back', async () => {
    const { call, sessionId } = await boot()
    const patched = await call('PATCH', `/api/tavern/sessions/${sessionId}/settings`, {
      autoCandidates: false, mvuInjectMode: 'display-only', promptMode: 'minimal',
      injectWorldInfo: false, injectPreset: false, injectPosture: false, injectGuides: false,
      backgroundModel: { provider: 'p', model: 'm' },
    })
    expect(patched.status).toBe(200)
    const settings = patched.json['settings'] as Record<string, unknown>
    expect(settings['promptMode']).toBe('minimal')
    expect(settings['backgroundModel']).toEqual({ provider: 'p', model: 'm' })

    // Out-of-union mode values are rejected with 400 without mutating stored settings.
    const invalidModes = await call('PUT', `/api/tavern/sessions/${sessionId}/settings`, {
      backgroundModel: null, promptMode: 'other', mvuInjectMode: 'other',
    })
    expect(invalidModes.status).toBe(400)

    // A null background model clears it cleanly while preserving other fields.
    const cleared = await call('PUT', `/api/tavern/sessions/${sessionId}/settings`, {
      backgroundModel: null,
    })
    expect(cleared.status).toBe(200)
    const next = cleared.json['settings'] as Record<string, unknown>
    expect(next['backgroundModel']).toBeNull()
    expect(next['promptMode']).toBe('minimal')
    expect((await call('PATCH', '/api/tavern/sessions/no-such-session/settings', {})).status).toBe(404)
  })

  it('exports the story as Markdown with the reminders stripped', async () => {
    const { call, sessionId } = await boot({ withWorkspaces: true })
    const session = contexts[contexts.length - 1]!.sessions.get(SessionId(sessionId))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>隐藏</system-reminder>用户正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '助手正文<UpdateVariable>_.set("a",1)</UpdateVariable>' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const exported = await call('GET', `/api/tavern/sessions/${sessionId}/export-story`)
    expect(exported.status).toBe(200)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('用户正文')
    expect(markdown).toContain('助手正文')
    expect(markdown).not.toContain('隐藏')
    expect(markdown).not.toContain('UpdateVariable')
    expect((await call('GET', '/api/tavern/sessions/no-such-session/export-story')).status).toBe(404)
  })

  it('freezes the session profile with and without a forced enable', async () => {
    const { call, sessionId } = await boot()
    const frozen = await call('POST', `/api/tavern/sessions/${sessionId}/profile/freeze`, { enabled: true })
    expect(frozen.status).toBe(200)
    const off = await call('POST', `/api/tavern/sessions/${sessionId}/profile/freeze`, { enabled: false })
    expect((off.json['snapshot'] as { enabled: boolean }).enabled).toBe(false)
  })

  it('runs the background routes, which return early for a session with no card', async () => {
    const { call, sessionId } = await boot()
    // The plugin always constructs a runner, so the 503 branch is reachable only
    // by calling `registerTavernHttpRoutes` directly. With no bound card and no
    // scenario both tasks return before touching the model.
    const candidates = await call('POST', `/api/tavern/sessions/${sessionId}/candidates`, { guidance: '更冒险' })
    expect(candidates.status).toBe(200)
    expect(candidates.json['candidates']).toEqual([])

    const retried = await call('POST', `/api/tavern/sessions/${sessionId}/settlement/retry`, {})
    expect(retried.status).toBe(200)
    expect(retried.json['ok']).toBe(true)

    // A session that is not loaded is still refused before the runner.
    expect((await call('POST', '/api/tavern/sessions/no-such-session/candidates', {})).status).toBe(404)
    expect((await call('POST', '/api/tavern/sessions/no-such-session/settlement/retry', {})).status).toBe(404)
  })
})

describe('slash and AI assist', () => {
  it('runs a slash command with and without a session', async () => {
    const { call, sessionId } = await boot()
    const bare = await call('POST', '/api/tavern/slash', { command: '/echo 你好' })
    expect(bare.status).toBe(200)
    expect((bare.json['result'] as { output: string }).output).toBe('你好')

    const scoped = await call('POST', '/api/tavern/slash', { command: '/setvar hp=10', sessionId })
    expect(scoped.status).toBe(200)
    // The assignment commits into the session, so the MVU view reflects it.
    const mvu = await call('GET', `/api/tavern/sessions/${sessionId}/mvu`)
    expect((mvu.json['variables'] as Record<string, unknown>)['hp']).toBe(10)
  })

  it('refuses every external model override and a blank input', async () => {
    const { call } = await boot()
    for (const field of ['llmConfig', 'baseUrl', 'apiKey', 'endpoint']) {
      const res = await call('POST', '/api/tavern/ai/assist', { input: 'x', [field]: 'http://evil' })
      expect(res.status, field).toBe(400)
      expect(res.json['code'], field).toBe('SSRF_DISALLOWED')
    }
    expect((await call('POST', '/api/tavern/ai/assist', { input: '   ' })).status).toBe(400)
  })

  it('reports a missing default model and runs the assist when one exists', async () => {
    const bare = await boot()
    const refused = await bare.call('POST', '/api/tavern/ai/assist', { input: '正文' })
    expect(refused.status).toBe(400)
    expect(String(refused.json['error'])).toContain('NO_DEFAULT_MODEL')

    const rig = await boot({ withDefaultModel: true })
    const ran = await rig.call('POST', '/api/tavern/ai/assist', { task: 'cast', input: '正文' })
    expect(ran.status).toBe(200)
    expect(ran.json['text']).toBe('生成文本')
  })
})

describe('extended card, script chunk, and history search routes', () => {
  it('creates a card from scratch, uploads avatar, and exports SillyTavern V2 JSON', async () => {
    const { call } = await boot()
    const created = await call('POST', '/api/tavern/cards', {
      name: '星辰守望者',
      creator: 'Tester',
      tags: ['奇幻', '悬疑'],
      greetings: ['夜色微凉，欢迎来到天文台。'],
      description: '守望星海的记录者',
    })
    expect(created.status).toBe(200)
    const card = created.json['card'] as { cardId: string; name: string; hasAvatar: boolean }
    expect(card.name).toBe('星辰守望者')
    expect(card.hasAvatar).toBe(false)

    const invalidAvatar = await call('POST', `/api/tavern/cards/${card.cardId}/avatar`, Buffer.from('not-an-image'), { 'content-type': 'application/octet-stream' })
    expect(invalidAvatar.status).toBe(400)
    const avatarBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    const uploaded = await call('POST', `/api/tavern/cards/${card.cardId}/avatar`, avatarBytes, { 'content-type': 'application/octet-stream' })
    expect(uploaded.status).toBe(200)
    expect((uploaded.json['card'] as { hasAvatar: boolean }).hasAvatar).toBe(true)

    const exported = await call('GET', `/api/tavern/cards/${card.cardId}/export`)
    expect(exported.status).toBe(200)
    expect(String(exported.json['filename'])).toContain('.card.json')
    const exportedCard = exported.json['card'] as { spec: string; data: { name: string } }
    expect(exportedCard.spec).toBe('chara_card_v2')
    expect(exportedCard.data.name).toBe('星辰守望者')
  })

  it('updates script chunks via PATCH and searches session history floors', async () => {
    const { call, sessionId } = await boot()
    const imported = await call('POST', '/api/tavern/scripts', {
      title: '测试剧本',
      rawText: '第一段剧情内容\n\n第二段剧情内容',
    })
    const scriptId = (imported.json['script'] as { id: string }).id
    const patched = await call('PATCH', `/api/tavern/scripts/${scriptId}`, {
      chunks: [
        { index: 0, title: '第一幕：起雾', text: '浓雾笼罩了古老码头。' },
        { index: 1, title: '第二幕：钟声', text: '午夜钟声响起。' },
      ],
    })
    expect(patched.status).toBe(200)
    const updatedScript = patched.json['script'] as { chunkCount: number; chunks: Array<{ title: string }> }
    expect(updatedScript.chunkCount).toBe(2)
    expect(updatedScript.chunks[0]?.title).toBe('第一幕：起雾')

    const emptySearch = await call('GET', `/api/tavern/sessions/${sessionId}/history-search?q=${encodeURIComponent('不存在')}`)
    expect(emptySearch.status).toBe(200)
    expect(Array.isArray(emptySearch.json['matches'])).toBe(true)
  })
})
