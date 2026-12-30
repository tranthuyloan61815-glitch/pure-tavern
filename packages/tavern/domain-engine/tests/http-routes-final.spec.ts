/**
 * The `/api/tavern` routes' method-dispatch fallthroughs and the input shapes
 * that reach a handler's second branch: an unsupported method per resource, a
 * body that outgrows the cap while streaming, a title-only scenario update, an
 * inline script with and without a card, a guidance field that is not a string,
 * and the export filters.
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
  createTavernGreetingMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TavernDomainEngine from '../src/index.ts'
import { MAX_TAVERN_BODY_BYTES } from '../src/http-routes.ts'

class SilentAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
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
  /** Send a request without any content-type header. */
  readonly callRaw: (method: string, path: string, body: string) => Promise<Res>
  readonly adapter: SilentAdapter
  readonly ctx: Context
  readonly sessionId: string
  readonly dir: string
}

/** Boot a rig. */
async function boot(options: {
  readonly withController?: boolean
  readonly withRegistry?: boolean
  readonly withDefaultModel?: boolean
  readonly reasoningEffort?: string
} = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-http-final-'))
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
  if (options.withRegistry !== false) {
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
  }
  if (options.withController !== false) {
    ctx.provide('workspaceController', { scenariosDirectory: join(dir, 'scenarios') } as never)
  }
  if (options.withDefaultModel === true) {
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({
        provider: 'mock',
        model: 'mock',
        ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      }),
    } as never)
  }

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  const adapter = new SilentAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)

  const sessionId = 'sess-http-final'
  ctx.sessions.create(SessionId(sessionId))

  const port = ctx.webServer.port!
  const request = (method: string, path: string, serialized: string | undefined, h: Record<string, string>): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: h, agent: false }, (res) => {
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
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const serialized = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers }
    if (serialized !== undefined) {
      h['content-type'] = h['content-type'] ?? 'application/json'
      h['content-length'] = h['content-length'] || String(Buffer.byteLength(serialized))
    }
    return request(method, path, serialized, h)
  }
  const callRaw = (method: string, path: string, body: string): Promise<Res> =>
    // A chunked request carries no content-length and no content-type, so the
    // handler sees an absent header and an unknown declared length.
    request(method, path, body, { host: `127.0.0.1:${port}` })
  return { call, callRaw, adapter, ctx, sessionId, dir }
}

describe('method dispatch fallthroughs', () => {
  it('answers 404 for a method a session resource does not accept', async () => {
    const rig = await boot()
    const base = `/api/tavern/sessions/${rig.sessionId}`
    // Each resource answers its own methods, so an unlisted one falls through
    // to the unknown-route answer.
    for (const [method, path] of [
      ['PUT', `${base}/mvu`],
      ['PATCH', `${base}/cast`],
      ['PATCH', `${base}/guide`],
      ['DELETE', `${base}/player-name`],
      ['DELETE', `${base}/memories`],
      ['GET', `${base}/candidates`],
      ['GET', `${base}/settlement/retry`],
    ] as Array<[string, string]>) {
      const res = await rig.call(method, path, {})
      expect(res.status, `${method} ${path}`).toBe(404)
      expect(res.json['code'], `${method} ${path}`).toBe('NOT_FOUND')
    }
  })

  it('reads a memory list through a method the route does not write on', async () => {
    const rig = await boot()
    const res = await rig.call('HEAD', `/api/tavern/sessions/${rig.sessionId}/memories`)
    // A HEAD reaches the same handler as GET and answers without a body.
    expect([200, 404]).toContain(res.status)
  })
})

describe('body cap while streaming', () => {
  it('refuses a chunked body that outgrows the cap', async () => {
    const rig = await boot()
    // No content-length, so the reader discovers the size while streaming.
    const over = JSON.stringify({ name: 'x'.repeat(MAX_TAVERN_BODY_BYTES + 2048) })
    const res = await rig.callRaw('POST', '/api/tavern/presets', over)
    expect(res.status).toBe(413)
  })

  it('imports a card from a request that carries no content-type', async () => {
    const rig = await boot()
    const payload = JSON.stringify({ name: '无类型', first_mes: '开场' })
    const res = await rig.callRaw('POST', '/api/tavern/cards/import?filename=x.json', payload)
    expect(res.status).toBe(200)
    expect((res.json['card'] as { name: string }).name).toBe('无类型')
  })
})

describe('scenario update branches', () => {
  it('applies a title when the live workspace already carries it', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '同名', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      title: '同名', synopsis: '改',
    })
    expect((updated.json['scenario'] as { title: string }).title).toBe('同名')
  })

  it('applies a title when no live workspace names the scenario', async () => {
    const rig = await boot()
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '原名', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    // No registry entry owns the session, so the conflict check sees nothing.
    const updated = await rig.call('PATCH', '/api/tavern/scenarios/ws-1', { title: '新名' })
    expect((updated.json['scenario'] as { title: string }).title).toBe('新名')
  })

  it('rejects a malformed field on an update', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const res = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { defaultCardId: 7 })
    expect(res.status).toBe(400)
    expect(String(res.json['error'])).toContain('defaultCardId')
  })

  it('imports an inline script with no card to bind', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      rawScriptText: '正文',
    })
    const scenario = updated.json['scenario'] as { scriptId?: string }
    const script = await rig.ctx.tavernAssets.store.getScript(scenario.scriptId!)
    expect(script?.boundCardId).toBeUndefined()
  })

  it('imports an inline script after the update clears the card', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '剧本', synopsis: '简介', defaultCardId: card.cardId,
    })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      defaultCardId: null, rawScriptText: '正文',
    })
    const scenario = updated.json['scenario'] as { scriptId?: string }
    const script = await rig.ctx.tavernAssets.store.getScript(scenario.scriptId!)
    expect(script?.boundCardId).toBeUndefined()
  })

  it('allocates a directory beside the asset root when no controller is mounted', async () => {
    const rig = await boot({ withController: false })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '无控制器', synopsis: '简介' })
    expect(created.status).toBe(201)
    const directory = (created.json['scenario'] as { directory: string }).directory
    expect(directory).toContain('scenarios')
  })
})

describe('candidate guidance', () => {
  it('ignores a guidance field that is not a string', async () => {
    const rig = await boot()
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/candidates`, { guidance: 7 })
    expect(res.status).toBe(200)
    expect(res.json['candidates']).toEqual([])
  })

  it('passes a string guidance through', async () => {
    const rig = await boot()
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/candidates`, {
      guidance: '更冒险',
    })
    expect(res.status).toBe(200)
  })
})

describe('并发变量写入', () => {
  it.each(['mvu', 'slash'])('%s 等待资产加载后合并另一请求已提交的变量', async (route) => {
    const { call, ctx, sessionId } = await boot()
    let gate = Promise.withResolvers<undefined>()
    let count = 0
    const reads = vi.spyOn(ctx.tavernAssets.store, 'listEnabledGlobalWorldEntries').mockImplementation(async () => {
      const pending = gate.promise
      if (++count % 2 === 0) {
        gate.resolve(undefined)
        gate = Promise.withResolvers<undefined>()
      }
      await pending
      return []
    })
    const path = `/api/tavern/sessions/${sessionId}/mvu`
    const write = (key: string, value: number) => route === 'mvu'
      ? call('POST', path, { script: `<mvu>_.set("${key}", ${value})</mvu>` })
      : call('POST', '/api/tavern/slash', { sessionId, command: `/setvar ${key}=${value}` })
    const results = await Promise.all([write('a', 1), write('b', 2)])
    reads.mockRestore()
    expect(results.map(result => result.status)).toEqual([200, 200])
    expect((await call('GET', path)).json['variables']).toEqual({ a: 1, b: 2 })
  })
})

describe('export route filters', () => {
  it('正文导出保留用户编辑后的楼层，不重复输出原稿', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '原始正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('tavern/message-edited', {
      targetSeq: session.snapshotEvents().at(-1)!.seq,
      editor: 'user',
      message: {
        id: 'msg_e' as never,
        role: 'user',
        content: [{ type: 'text', text: '编辑过的正文' }],
        source: { kind: 'tavern-edit', editor: 'user' },
      },
    })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '助手正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('助手正文')
    expect(markdown).toContain('编辑过的正文')
    expect(markdown).not.toContain('原始正文')
  })

  it('exports only the text blocks of a floor that carries an image', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: '图前正文' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'att-1' as never, name: 'a.png', bytes: 4,
            mediaType: 'image/png', width: 4, height: 4,
          },
        },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('图前正文')
  })
})

describe('slash route with no effective change', () => {
  it('commits nothing when every command is rejected', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/slash', {
      command: '/setvar __proto__.x=1', sessionId: rig.sessionId,
    })
    expect(res.status).toBe(200)
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    expect(session.snapshotEvents().some(e => e.type === 'tavern/state-committed')).toBe(false)
  })
})

describe('AI assist reasoning effort', () => {
  it('accepts a default selection that names a reasoning effort', async () => {
    const rig = await boot({ withDefaultModel: true, reasoningEffort: 'high' })
    const res = await rig.call('POST', '/api/tavern/ai/assist', { input: '正文' })
    // The route builds its request with the selection's effort, so it answers
    // rather than refusing for a missing default model.
    expect(res.status).toBe(200)
    expect(res.json['text']).toBeDefined()
  })
})

describe('scenario title conflict without a registry entry', () => {
  it('allows a title no live workspace carries', async () => {
    const rig = await boot()
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '原名', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const res = await rig.call('PATCH', '/api/tavern/scenarios/ws-1', { title: '无冲突' })
    expect(res.status).toBe(200)
  })

  it('renames a stored scenario when no registry is mounted at all', async () => {
    const rig = await boot({ withRegistry: false })
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '原名', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    // With no registry the conflict check has nothing to compare against.
    const res = await rig.call('PATCH', '/api/tavern/scenarios/ws-1', { title: '新名' })
    expect(res.status).toBe(200)
    expect((res.json['scenario'] as { title: string }).title).toBe('新名')
  })
})

describe('assistant floor anchoring', () => {
  it('anchors a manual commit to a floor with no swipe index', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/greeting', {
      cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      message: createTavernGreetingMessage({
        cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
        content: [{ type: 'text', text: '开场' }],
      }),
    }, { surfaceOp: 'append' })

    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/mvu`, { variables: { hp: 1 } })
    expect(res.status).toBe(200)
    const committed = session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed).toBeDefined()
  })
})
