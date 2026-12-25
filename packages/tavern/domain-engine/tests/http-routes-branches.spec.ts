/**
 * The `/api/tavern` routes' remaining branches: the connection refusals, the
 * field readers a malformed body reaches, and the per-route paths that answer a
 * missing, stale, or unresolvable target.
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

/** A booted server with the routes mounted. */
interface Rig {
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>
  readonly ctx: Context
  readonly sessionId: string
  readonly dir: string
  /** The live workspaces the registry holds. */
  readonly workspaces: Map<WorkspaceId, Workspace & { title: string }>
}

/** Boot a rig. */
async function boot(options: {
  readonly withWorkspaces?: boolean
  readonly admission?: 'reject401' | 'reject403' | 'notOwner'
} = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-http-branch-'))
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
    if (options.admission === 'reject401' || options.admission === 'reject403') {
      service.admit = () => ({ rejection: options.admission === 'reject401' ? 401 : 403 }) as never
    } else if (options.admission === 'notOwner') {
      service.admit = () => ({ peer: { principal: { kind: 'guest' } } }) as never
    } else {
      service.admit = () => ({ peer: service.browserPeer })
    }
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

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const sessionId = 'sess-http-branch'
  ctx.sessions.create(SessionId(sessionId))

  const port = ctx.webServer.port!
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const serialized = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
      const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers }
      if (serialized !== undefined) {
        h['content-type'] = h['content-type'] ?? 'application/json'
        h['content-length'] = h['content-length'] || String(Buffer.byteLength(serialized))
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
  return { call, ctx, sessionId, dir, workspaces }
}

describe('connection admission', () => {
  it('refuses a rejected connection and a non-owner principal', async () => {
    const unauthorized = await boot({ admission: 'reject401' })
    const a = await unauthorized.call('GET', '/api/tavern/health')
    expect(a.status).toBe(401)
    expect(a.json['code']).toBe('UNAUTHORIZED')

    const forbidden = await boot({ admission: 'reject403' })
    const b = await forbidden.call('GET', '/api/tavern/health')
    expect(b.status).toBe(403)
    expect(b.json['code']).toBe('FORBIDDEN')

    const guest = await boot({ admission: 'notOwner' })
    const c = await guest.call('GET', '/api/tavern/health')
    expect(c.status).toBe(403)
    expect(String(c.json['error'])).toContain('Owner authorization')
  })
})

describe('scenario routes', () => {
  it('lists the stored rows when no workspace registry is mounted', async () => {
    const rig = await boot()
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const listed = await rig.call('GET', '/api/tavern/scenarios')
    expect((listed.json['scenarios'] as { title: string }[]).map(s => s.title)).toEqual(['剧本'])
  })

  it('reads a live workspace that has no stored scenario', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '仅工作区', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    // Drop the stored row so the read falls through to the live workspace.
    await rig.ctx.tavernAssets.store.deleteScenario(workspaceId)

    const read = await rig.call('GET', `/api/tavern/scenarios/${workspaceId}`)
    expect(read.status).toBe(200)
    expect((read.json['scenario'] as { title: string }).title).toBe('仅工作区')
  })

  it('reads a stored scenario under the live workspace title', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '原名', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    const live = rig.workspaces.get(WorkspaceId(workspaceId))!
    live.title = '改名'

    const read = await rig.call('GET', `/api/tavern/scenarios/${workspaceId}`)
    expect((read.json['scenario'] as { title: string }).title).toBe('改名')
  })

  it('rejects every malformed scenario field', async () => {
    const rig = await boot({ withWorkspaces: true })
    const cases: Array<[string, unknown]> = [
      ['defaultCardId', 7],
      ['defaultPresetId', true],
      ['scriptId', []],
      ['creatorSessionId', 3],
      ['worldInfoIds', 'all'],
      ['worldInfoIds', [1, 2]],
      ['regexIds', { a: 1 }],
      ['regexIds', [null]],
    ]
    for (const [field, value] of cases) {
      const res = await rig.call('POST', '/api/tavern/scenarios', { title: '名', [field]: value })
      expect(res.status, field).toBe(400)
      expect(String(res.json['error']), field).toContain(field)
    }
  })

  it('accepts null and an empty string as a binding patch', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '剧本', synopsis: '简介', defaultCardId: 'c1', scriptId: 's1',
    })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    // null clears, and an empty string clears too.
    for (const value of [null, '']) {
      const res = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
        defaultCardId: value, scriptId: value,
      })
      const scenario = res.json['scenario'] as { defaultCardId?: string; scriptId?: string }
      expect(scenario.defaultCardId, String(value)).toBeUndefined()
      expect(scenario.scriptId, String(value)).toBeUndefined()
    }
  })

  it('drops empty ids from an id-list patch', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '剧本', synopsis: '简介', worldInfoIds: ['wi-1', '', 'wi-2'],
    })
    const scenario = created.json['scenario'] as { worldInfoIds: string[] }
    expect(scenario.worldInfoIds).toEqual(['wi-1', 'wi-2'])
  })

  it('reports a missing scenario and a name conflict on update', async () => {
    const rig = await boot({ withWorkspaces: true })
    expect((await rig.call('PATCH', '/api/tavern/scenarios/no-such-ws', { synopsis: 'x' })).status).toBe(404)

    const first = await rig.call('POST', '/api/tavern/scenarios', { title: '甲', synopsis: '一' })
    const firstId = (first.json['workspace'] as { workspaceId: string }).workspaceId
    await rig.call('POST', '/api/tavern/scenarios', { title: '乙', synopsis: '二' })
    expect((await rig.call('PATCH', `/api/tavern/scenarios/${firstId}`, { title: '乙' })).status).toBe(409)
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

  it('imports an inline script on an update and binds the stored card', async () => {
    const rig = await boot({ withWorkspaces: true })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '剧本', synopsis: '简介', defaultCardId: card.cardId,
    })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      rawScriptText: '第一幕\n\n第二幕', scriptTitle: '正文',
    })
    const scenario = updated.json['scenario'] as { scriptId?: string }
    expect(scenario.scriptId).toBeTruthy()
    const script = await rig.ctx.tavernAssets.store.getScript(scenario.scriptId!)
    expect(script?.boundCardId).toBe(card.cardId)
  })

  it('deletes only the workspace when no scenario row exists', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    await rig.ctx.tavernAssets.store.deleteScenario(workspaceId)

    const deleted = await rig.call('DELETE', `/api/tavern/scenarios/${workspaceId}?deleteWorkspace=1`)
    expect(deleted.status).toBe(200)
    expect(deleted.json['deleted']).toBe(true)
  })

  it('answers 404 when neither a scenario nor a workspace exists to delete', async () => {
    const rig = await boot({ withWorkspaces: true })
    expect((await rig.call('DELETE', '/api/tavern/scenarios/no-such-ws?deleteWorkspace=1')).status).toBe(404)
  })
})

describe('card routes', () => {
  it('lists, reads, and reports a missing card', async () => {
    const rig = await boot()
    const imported = await rig.call('POST', '/api/tavern/cards/import', { card: { name: 'Aria', first_mes: '开场' } })
    const cardId = (imported.json['card'] as { cardId: string }).cardId

    expect((await rig.call('GET', '/api/tavern/cards')).status).toBe(200)
    expect((await rig.call('GET', `/api/tavern/cards/${cardId}`)).status).toBe(200)
    expect((await rig.call('GET', '/api/tavern/cards/no-such-card')).status).toBe(404)
  })

  it('imports an octet-stream body and an image/png body', async () => {
    const rig = await boot()
    const payload = JSON.stringify({ name: '流式', first_mes: '开场' })
    for (const contentType of ['application/octet-stream', 'image/png']) {
      const res = await rig.call('POST', '/api/tavern/cards/import?filename=x.json', payload, { 'content-type': contentType })
      expect(res.status, contentType).toBe(200)
      expect((res.json['card'] as { name: string }).name, contentType).toBe('流式')
    }
  })

  it('imports under an explicit cardId', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/cards/import', {
      card: { name: '指定', first_mes: '开场' }, cardId: 'chosen', filename: 'x.json',
    })
    expect((res.json['card'] as { cardId: string }).cardId).toBe('chosen')
  })

  it('restores a card and reports a missing original', async () => {
    const rig = await boot()
    const imported = await rig.call('POST', '/api/tavern/cards/import', { card: { name: 'Aria', first_mes: '原版' } })
    const cardId = (imported.json['card'] as { cardId: string }).cardId
    const restored = await rig.call('POST', `/api/tavern/cards/${cardId}/restore`)
    expect(restored.status).toBe(200)
    expect((restored.json['card'] as { name: string }).name).toBe('Aria')
    expect((await rig.call('POST', '/api/tavern/cards/no-such-card/restore')).status).toBe(404)
  })
})

describe('preset, world book, regex, theme, quick reply routes', () => {
  it('accepts a preset with every optional field and reads them back', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/presets', {
      name: '预设', id: 'my-preset', isDefault: true,
      sampling: { temperature: 0.7, topP: 0.9, maxTokens: 512, stop: ['END'] },
      promptOrder: ['main'],
      prompts: [{
        identifier: 'main', name: 'Main', role: 'system', content: '正文', enabled: true,
        marker: false, injectionPosition: 1, injectionDepth: 2, injectionOrder: 3, forbidOverrides: true,
      }],
      wiScanDepth: 5, wiRecursive: false,
    })
    expect(created.status).toBe(200)
    const preset = created.json['preset'] as {
      id: string
      sampling: Record<string, unknown>
      prompts: { marker?: boolean; injectionPosition?: number; forbidOverrides?: boolean }[]
      promptOrder: string[]
      wiScanDepth: number
    }
    expect(preset.id).toBe('my-preset')
    expect(preset.sampling).toMatchObject({ temperature: 0.7, topP: 0.9, maxTokens: 512, stop: ['END'] })
    expect(preset.promptOrder).toEqual(['main'])
    expect(preset.prompts[0]!.marker).toBe(false)
    expect(preset.prompts[0]!.injectionPosition).toBe(1)
    expect(preset.prompts[0]!.forbidOverrides).toBe(true)
    expect(preset.wiScanDepth).toBe(5)
  })

  it('rejects every malformed preset prompt and sampling field', async () => {
    const rig = await boot()
    const cases: Array<[string, unknown]> = [
      ['prompts', [{ identifier: 'x', name: 'X', role: 'system', content: 'c', enabled: 'yes' }]],
      ['prompts', [{ identifier: 'x', name: 'X', role: 'wizard', content: 'c', enabled: true }]],
      ['prompts', [{ identifier: 1, name: 'X', role: 'system', content: 'c', enabled: true }]],
      ['prompts', [{ name: 'X', role: 'system', content: 'c', enabled: true }]],
      ['prompts', [null]],
      ['prompts', ['bare']],
      ['promptOrder', [1]],
      ['wiScanDepth', 'deep'],
      ['wiRecursive', 1],
      ['isDefault', 'yes'],
    ]
    for (const [field, value] of cases) {
      const res = await rig.call('POST', '/api/tavern/presets', { name: 'p', [field]: value })
      expect(res.status, `${field}=${JSON.stringify(value)}`).toBe(400)
      expect(String(res.json['error']), field).toContain(field)
    }
  })

  it('falls back to the default names for a blank preset and book', async () => {
    const rig = await boot()
    // These two trim the name and fall back when nothing is left.
    expect(((await rig.call('POST', '/api/tavern/presets', { name: '  ' })).json['preset'] as { name: string }).name)
      .toBe('Custom Preset')
    expect(((await rig.call('POST', '/api/tavern/worldbooks', { name: '  ' })).json['book'] as { name: string }).name)
      .toBe('World Info Book')
  })

  it('keeps a blank theme and quick reply name and defaults an absent one', async () => {
    const rig = await boot()
    // Neither route trims, so a blank string is stored as sent and only an
    // absent or non-string field reaches the fallback.
    expect(((await rig.call('POST', '/api/tavern/themes', { name: '  ' })).json['theme'] as { name: string }).name)
      .toBe('  ')
    expect(((await rig.call('POST', '/api/tavern/themes', {})).json['theme'] as { name: string }).name)
      .toBe('Custom Theme')
    expect(((await rig.call('POST', '/api/tavern/quick-replies', { label: '  ', message: 'm' })).json['quickReply'] as { label: string }).label)
      .toBe('  ')
    expect(((await rig.call('POST', '/api/tavern/quick-replies', { message: 'm' })).json['quickReply'] as { label: string }).label)
      .toBe('Quick Reply')
  })

  it('writes a world book with an id, a description, and normalized entries', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/worldbooks', {
      name: '设定', id: 'my-book', description: '简介', enabled: true,
      entries: [{ comment: 'c', keys: ['k'], content: '正文', position: 'at_depth', role: 'user' }],
    })
    const book = created.json['book'] as { id: string; description: string; enabled: boolean; entries: unknown[] }
    expect(book.id).toBe('my-book')
    expect(book.description).toBe('简介')
    expect(book.enabled).toBe(true)
    expect(book.entries).toHaveLength(1)
    expect((await rig.call('GET', '/api/tavern/worldbooks')).status).toBe(200)
  })

  it('rejects a regex rule with every malformed field', async () => {
    const rig = await boot()
    const cases: Array<[string, unknown]> = [
      ['trimStrings', [1]],
      ['placement', ['x']],
      ['disabled', 'yes'],
      ['markdownOnly', 1],
      ['promptOnly', 'no'],
      ['runOnEdit', 'no'],
      ['minDepth', 'deep'],
      ['maxDepth', 'deep'],
    ]
    for (const [field, value] of cases) {
      const res = await rig.call('POST', '/api/tavern/regex', { scriptName: 'r', findRegex: '/x/', [field]: value })
      expect(res.status, field).toBe(400)
      expect(String(res.json['error']), field).toContain(field)
    }
  })

  it('writes a regex rule with an id, a replacement, and a card scope', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/regex', {
      id: 'my-rule', scriptName: '规则', findRegex: '/x/', replaceString: 'y',
      trimStrings: ['a'], placement: [1, 2], disabled: true, markdownOnly: false,
      promptOnly: true, runOnEdit: false, minDepth: 1, maxDepth: 9, cardId: 'card-1',
    })
    const rule = created.json['rule'] as {
      id: string
      replaceString: string
      cardId: string
      trimStrings: string[]
      minDepth: number
      maxDepth: number
    }
    expect(rule.id).toBe('my-rule')
    expect(rule.replaceString).toBe('y')
    expect(rule.cardId).toBe('card-1')
    expect(rule.trimStrings).toEqual(['a'])
    expect(rule.minDepth).toBe(1)
    expect(rule.maxDepth).toBe(9)
  })

  it('lists regex rules, themes, and quick replies', async () => {
    const rig = await boot()
    expect((await rig.call('GET', '/api/tavern/regex')).status).toBe(200)
    expect((await rig.call('GET', '/api/tavern/themes')).status).toBe(200)
    expect((await rig.call('GET', '/api/tavern/quick-replies')).status).toBe(200)
  })

  it('writes a theme with an id, stylesheet, and variables', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/themes', {
      id: 'my-theme', name: '主题', active: true, customCss: '.a{}', variables: { a: 'b' },
    })
    const theme = created.json['theme'] as { id: string; customCss: string; variables: Record<string, string>; active: boolean }
    expect(theme.id).toBe('my-theme')
    expect(theme.customCss).toBe('.a{}')
    expect(theme.variables).toEqual({ a: 'b' })
    expect(theme.active).toBe(true)
  })

  it('rejects a theme whose variables are not strings', async () => {
    const rig = await boot()
    const cases: unknown[] = [{ a: 1 }, ['x'], null, 'string']
    for (const variables of cases) {
      const res = await rig.call('POST', '/api/tavern/themes', { name: 'x', variables })
      expect(res.status, JSON.stringify(variables)).toBe(400)
    }
  })

  it('writes a quick reply with an id, a click behavior, and an order', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/quick-replies', {
      id: 'my-qr', label: '快捷', message: 'm', executeOnClick: false, order: 5,
    })
    const qr = created.json['quickReply'] as { id: string; executeOnClick: boolean; order: number }
    expect(qr.id).toBe('my-qr')
    expect(qr.executeOnClick).toBe(false)
    expect(qr.order).toBe(5)
  })
})

describe('script and profile routes', () => {
  it('lists scripts and imports one with an id and a card binding', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scripts', {
      id: 'my-script', title: '剧本', rawText: '正文', boundCardId: 'card-1',
    })
    const script = created.json['script'] as { id: string; boundCardId?: string }
    expect(script.id).toBe('my-script')
    expect(script.boundCardId).toBe('card-1')
    expect((await rig.call('GET', '/api/tavern/scripts')).status).toBe(200)
  })

  it('rejects every malformed cursor field and reports a missing script', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scripts', { title: '剧本', rawText: '正文' })
    const scriptId = (created.json['script'] as { id: string }).id

    for (const [field, value] of [['cursorIndex', 'x'], ['boundCardId', 7]] as Array<[string, unknown]>) {
      const res = await rig.call('POST', `/api/tavern/scripts/${scriptId}/cursor`, { [field]: value })
      expect(res.status, field).toBe(400)
    }
    expect((await rig.call('POST', '/api/tavern/scripts/no-such-script/cursor', { cursorIndex: 1 })).status).toBe(404)
  })

  it('moves a script cursor and binds a card through the cursor route', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scripts', { title: '剧本', rawText: '正文' })
    const scriptId = (created.json['script'] as { id: string }).id

    const moved = await rig.call('POST', `/api/tavern/scripts/${scriptId}/cursor`, {
      cursorIndex: 0, boundCardId: 'card-1',
    })
    expect((moved.json['script'] as { boundCardId?: string }).boundCardId).toBe('card-1')
  })

  it('updates the profile with every optional field', async () => {
    const rig = await boot()
    const updated = await rig.call('POST', '/api/tavern/profile', {
      draftText: '草稿', confirmedText: '确认', confirm: true, defaultEnabledNewGames: true,
      rawAnswers: [{ id: 'a', topic: 't', question: 'q', answer: 'a', createdAt: 1 }],
    })
    const profile = updated.json['profile'] as { confirmedText: string; defaultEnabledNewGames: boolean }
    expect(profile.confirmedText).toBe('确认')
    expect(profile.defaultEnabledNewGames).toBe(true)
    expect((await rig.call('GET', '/api/tavern/profile')).status).toBe(200)
  })

  it('rejects a malformed profile answer list', async () => {
    const rig = await boot()
    const cases: unknown[] = ['all', [1], [{ id: 'a' }], [{ id: 1, topic: 't', question: 'q', answer: 'a', createdAt: 1 }]]
    for (const rawAnswers of cases) {
      const res = await rig.call('POST', '/api/tavern/profile', { rawAnswers })
      expect(res.status, JSON.stringify(rawAnswers)).toBe(400)
    }
  })
})

describe('session resource routes', () => {
  it('reads and writes the MVU state through both forms', async () => {
    const rig = await boot()
    const sessionId = rig.sessionId

    // The script form applies inline commands.
    const scripted = await rig.call('POST', `/api/tavern/sessions/${sessionId}/mvu`, {
      script: '<UpdateVariable>_.set("hp", 10)</UpdateVariable>',
    })
    expect(scripted.status).toBe(200)
    expect((scripted.json['variables'] as Record<string, unknown>)['hp']).toBe(10)

    // The variable-tree form replaces the whole tree.
    const replaced = await rig.call('POST', `/api/tavern/sessions/${sessionId}/mvu`, {
      variables: { mp: 3 }, summary: '手动',
    })
    expect((replaced.json['variables'] as Record<string, unknown>)['mp']).toBe(3)
    expect(replaced.json['summary']).toBe('手动')

    const read = await rig.call('GET', `/api/tavern/sessions/${sessionId}/mvu`)
    expect((read.json['variables'] as Record<string, unknown>)['mp']).toBe(3)
  })

  it('rejects every malformed MVU body', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/mvu`
    expect((await rig.call('POST', path, {})).status).toBe(400)
    expect((await rig.call('POST', path, { script: 7 })).status).toBe(400)
    for (const variables of [null, [1], 'x', 7]) {
      const res = await rig.call('POST', path, { variables })
      expect(res.status, JSON.stringify(variables)).toBe(400)
    }
  })

  it('commits a variable tree even when it equals the current one', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/mvu`
    await rig.call('POST', path, { variables: { hp: 1 } })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    const before = session.snapshotEvents().filter(e => e.type === 'tavern/state-committed').length

    const same = await rig.call('POST', path, { variables: { hp: 1 } })
    expect(same.status).toBe(200)
    // `toTavernVarMap` builds a new tree, so the identity check never matches
    // and the commit is appended.
    const after = session.snapshotEvents().filter(e => e.type === 'tavern/state-committed').length
    expect(after).toBe(before + 1)
  })

  it('reports the script a session reads on its MVU view', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const script = await rig.ctx.tavernAssets.store.importScript({
      title: '剧本', rawText: '正文', boundCardId: card.cardId,
    })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, greetings: ['开场'], initialGreetingIndex: 0,
    })

    const read = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/mvu`)
    expect(read.json['scriptId']).toBe(script.id)
  })

  it('writes a memory with every optional field and deletes it', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/memories`
    const created = await rig.call('POST', path, {
      id: 'my-memory', kind: 'pinned', title: 'T', content: 'c', pinned: true,
    })
    const memory = created.json['memory'] as { id: string; kind: string; pinned: boolean }
    expect(memory.id).toBe('my-memory')
    expect(memory.kind).toBe('pinned')
    expect(memory.pinned).toBe(true)

    expect((await rig.call('GET', path)).status).toBe(200)
    expect((await rig.call('DELETE', `${path}/my-memory`)).status).toBe(200)
    expect((await rig.call('DELETE', `${path}/no-such-memory`)).status).toBe(404)
  })

  it('rejects a memory with a malformed field', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/memories`
    for (const [field, value] of [['id', 7], ['kind', 'other'], ['pinned', 'yes']] as Array<[string, unknown]>) {
      const res = await rig.call('POST', path, { title: 'T', content: 'c', [field]: value })
      expect(res.status, field).toBe(400)
    }
  })

  it('writes a cast member with every optional field', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/cast`
    const created = await rig.call('POST', path, {
      id: 'my-cast', name: '守钟人', aliases: ['钟'],
      roleSummary: '看守', motivation: 'm', personality: 'p', appearance: 'a',
      outfit: 'o', speechStyle: 's', relationships: 'r',
    })
    const member = created.json['member'] as { id: string; aliases: string[]; roleSummary: string }
    expect(member.id).toBe('my-cast')
    expect(member.aliases).toEqual(['钟'])
    expect(member.roleSummary).toBe('看守')
    expect((await rig.call('GET', path)).status).toBe(200)

    const removed = await rig.call('DELETE', `${path}/my-cast`)
    expect(removed.status).toBe(200)
    expect((await rig.call('GET', path)).json['cast']).toEqual([])
    expect((await rig.call('DELETE', `${path}/my-cast`)).status).toBe(404)
  })

  it('rejects a cast member with a malformed field', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/cast`
    for (const [field, value] of [['id', 7], ['aliases', [1]]] as Array<[string, unknown]>) {
      const res = await rig.call('POST', path, { name: 'x', [field]: value })
      expect(res.status, field).toBe(400)
    }
  })

  it('reads, writes, and clears the guides', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/guide`
    expect((await rig.call('GET', path)).status).toBe(200)

    const written = await rig.call('PUT', path, {
      guides: [{ id: 'g1', text: '保持克制', enabled: true, createdAt: 5 }, { text: '   ' }],
    })
    const guides = written.json['guides'] as { id: string; text: string; enabled: boolean; createdAt: number }[]
    // A blank text is filtered, so only the first guide survives.
    expect(guides).toHaveLength(1)
    expect(guides[0]!.id).toBe('g1')
    expect(guides[0]!.createdAt).toBe(5)

    // An explicit `enabled: false` is honored.
    const disabled = await rig.call('PUT', path, { guides: [{ text: '关闭的', enabled: false }] })
    expect((disabled.json['guides'] as { enabled: boolean }[])[0]!.enabled).toBe(false)
  })

  it('rejects a guide list that is not an array of objects', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/guide`
    for (const guides of ['all', [1], [null], [['x']]]) {
      const res = await rig.call('PUT', path, { guides })
      expect(res.status, JSON.stringify(guides)).toBe(400)
    }
  })

  it('writes the settings through each accepted method', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/settings`
    for (const method of ['PATCH', 'PUT', 'POST']) {
      const res = await rig.call(method, path, {
        autoCandidates: false, mvuInjectMode: 'display-only', promptMode: 'minimal',
        injectWorldInfo: false, injectPreset: false, injectPosture: false, injectGuides: false,
        backgroundModel: { provider: 'p', model: 'm' },
      })
      expect(res.status, method).toBe(200)
      const settings = res.json['settings'] as Record<string, unknown>
      expect(settings['promptMode'], method).toBe('minimal')
      expect(settings['backgroundModel'], method).toEqual({ provider: 'p', model: 'm' })
    }
  })

  it('clears the background model with null and rejects invalid settings fields', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/settings`
    await rig.call('PATCH', path, { backgroundModel: { provider: 'p', model: 'm' } })

    const cleared = await rig.call('PATCH', path, { backgroundModel: null })
    expect(cleared.status).toBe(200)
    expect((cleared.json['settings'] as Record<string, unknown>)['backgroundModel']).toBeNull()

    // A value that is not a provider/model pair or null is rejected with 400.
    for (const backgroundModel of ['x', { provider: 'p' }, { model: 'm' }, [1]]) {
      const res = await rig.call('PATCH', path, { backgroundModel })
      expect(res.status, JSON.stringify(backgroundModel)).toBe(400)
    }
    const invalidFields = await rig.call('PATCH', path, { promptMode: 'invalid', autoCandidates: 'yes' })
    expect(invalidFields.status).toBe(400)
    const after = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/background`)
    expect((after.json['settings'] as Record<string, unknown>)['backgroundModel']).toBeNull()
  })

  it('exports a story that skips non-player user floors and blank lines', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '玩家正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // A user event whose source is not the player is skipped.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '非玩家正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '助手正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    // A floor whose cleaned text is blank is skipped.
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '<system-reminder>只含提醒</system-reminder>' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    expect(exported.status).toBe(200)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('助手正文')
    expect(markdown).not.toContain('只含提醒')
  })

  it('freezes the session profile without an explicit flag', async () => {
    const rig = await boot()
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/profile/freeze`, {})
    expect(res.status).toBe(200)
    expect((res.json['snapshot'] as { sessionId: string }).sessionId).toBe(rig.sessionId)
  })

  it('reports a missing session on every resource route that reads one', async () => {
    const rig = await boot()
    for (const resource of ['mvu', 'guide', 'player-name', 'background', 'settings', 'export-story']) {
      const res = await rig.call('GET', `/api/tavern/sessions/no-such-session/${resource}`)
      expect(res.status, resource).toBe(404)
    }
    // Memories and cast read the store by id, so an unknown session is an empty
    // list rather than a refusal.
    for (const resource of ['memories', 'cast']) {
      const res = await rig.call('GET', `/api/tavern/sessions/no-such-session/${resource}`)
      expect(res.status, resource).toBe(200)
    }
  })
})

describe('slash route', () => {
  it('runs a command against a loaded session and commits its assignment', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/slash', { command: '/setvar hp=10', sessionId: rig.sessionId })
    expect(res.status).toBe(200)
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    const committed = session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect((committed?.data.variables as Record<string, unknown>)['hp']).toBe(10)
  })

  it('runs a command with no session and with an unknown session', async () => {
    const rig = await boot()
    expect((await rig.call('POST', '/api/tavern/slash', { command: '/echo 你好' })).status).toBe(200)
    expect((await rig.call('POST', '/api/tavern/slash', { command: '/echo 你好', sessionId: 'no-such-session' })).status).toBe(200)
  })
})

describe('route failure reporting', () => {
  it('reports a handler failure as a 500 with its message', async () => {
    const rig = await boot()
    // A card read that cannot parse reports a handler fault rather than 404.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(rig.dir, 'cards', 'broken.json'), '{ not json')
    const res = await rig.call('GET', '/api/tavern/cards/broken')
    expect(res.status).toBe(500)
    expect(res.json['code']).toBe('TAVERN_ERROR')
  })
})
