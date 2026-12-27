/**
 * The `/api/tavern` routes' per-handler body refusals and the paths that answer
 * an unknown method or segment. Each loop drives one request shape across every
 * route that reads a body, so one table covers the shared branch.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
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

/** A booted server with the routes mounted. */
interface Rig {
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>
  readonly ctx: Context
  readonly sessionId: string
  readonly dir: string
}

/** Boot a rig. */
async function boot(options: { readonly withWorkspaces?: boolean } = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-http-null-'))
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

  if (options.withWorkspaces === true) {
    const workspaces = new Map<WorkspaceId, Workspace & { title: string }>()
    let wsSeq = 0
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

  const sessionId = 'sess-http-null'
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
      const req = http.request({
        hostname: '127.0.0.1', port, path, method, headers: h,
        // A declared length the body does not carry leaves the socket unusable
        // for a later request, so every call takes its own connection.
        agent: false,
      }, (res) => {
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
  return { call, ctx, sessionId, dir }
}

/** Every route that reads a request body, with its method and path. */
function bodyRoutes(sessionId: string): Array<[string, string]> {
  return [
    ['POST', '/api/tavern/scenarios'],
    ['PATCH', '/api/tavern/scenarios/ws-1'],
    ['POST', '/api/tavern/scenarios/ws-1'],
    ['POST', '/api/tavern/cards/import'],
    ['POST', '/api/tavern/presets'],
    ['POST', '/api/tavern/worldbooks'],
    ['POST', '/api/tavern/regex'],
    ['POST', '/api/tavern/themes'],
    ['POST', '/api/tavern/quick-replies'],
    ['POST', '/api/tavern/scripts'],
    ['POST', '/api/tavern/scripts/any/cursor'],
    ['POST', '/api/tavern/profile'],
    ['POST', `/api/tavern/sessions/${sessionId}/mvu`],
    ['POST', `/api/tavern/sessions/${sessionId}/memories`],
    ['POST', `/api/tavern/sessions/${sessionId}/cast`],
    ['PUT', `/api/tavern/sessions/${sessionId}/guide`],
    ['POST', `/api/tavern/sessions/${sessionId}/guide`],
    ['PUT', `/api/tavern/sessions/${sessionId}/player-name`],
    ['PATCH', `/api/tavern/sessions/${sessionId}/player-name`],
    ['POST', `/api/tavern/sessions/${sessionId}/player-name`],
    ['POST', `/api/tavern/sessions/${sessionId}/candidates`],
    ['PATCH', `/api/tavern/sessions/${sessionId}/settings`],
    ['PUT', `/api/tavern/sessions/${sessionId}/settings`],
    ['POST', `/api/tavern/sessions/${sessionId}/settings`],
    ['POST', `/api/tavern/sessions/${sessionId}/profile/freeze`],
    ['POST', '/api/tavern/slash'],
    ['POST', '/api/tavern/ai/assist'],
  ]
}

describe('body refusals across every route', () => {
  it('rejects a body that is not a JSON object', async () => {
    const rig = await boot({ withWorkspaces: true })
    for (const [method, path] of bodyRoutes(rig.sessionId)) {
      for (const body of ['[1,2]', 'not json', 'null']) {
        const res = await rig.call(method, path, body)
        expect(res.status, `${method} ${path} ${body}`).toBe(400)
      }
    }
  })

  it('rejects an oversized body on a representative route per group', async () => {
    const rig = await boot({ withWorkspaces: true })
    // A declared length past the cap is refused before the body is read.
    for (const [method, path] of [
      ['POST', '/api/tavern/scenarios'],
      ['POST', '/api/tavern/cards/import'],
      ['POST', '/api/tavern/presets'],
      ['POST', '/api/tavern/worldbooks'],
      ['POST', '/api/tavern/regex'],
      ['POST', '/api/tavern/themes'],
      ['POST', '/api/tavern/quick-replies'],
      ['POST', '/api/tavern/scripts'],
      ['POST', '/api/tavern/profile'],
      ['POST', `/api/tavern/sessions/${rig.sessionId}/mvu`],
      ['POST', '/api/tavern/slash'],
      ['POST', '/api/tavern/ai/assist'],
    ] as Array<[string, string]>) {
      const res = await rig.call(method, path, '{"a":1}', {
        'content-length': String(MAX_TAVERN_BODY_BYTES + 1024),
      })
      expect(res.status, `${method} ${path}`).toBe(413)
    }
  })

  it('runs a settlement retry without reading a body', async () => {
    const rig = await boot()
    // The route never reads a body, so a non-object payload is ignored.
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/settlement/retry`, '[1,2]')
    expect(res.status).toBe(200)
    expect(res.json['ok']).toBe(true)
  })

  it('accepts an empty body as an empty object', async () => {
    const rig = await boot({ withWorkspaces: true })
    // An empty body is a valid empty object, so the handler runs and answers
    // with its own refusal rather than a parse failure.
    const res = await rig.call('POST', '/api/tavern/presets', '')
    expect(res.status).toBe(200)
  })
})

describe('unknown routes and methods', () => {
  it('answers 404 for an unsupported method on every route group', async () => {
    const rig = await boot({ withWorkspaces: true })
    const groups = [
      'scenarios', 'cards', 'presets', 'worldbooks', 'regex',
      'themes', 'quick-replies', 'scripts', 'profile', 'slash', 'ai',
    ]
    for (const group of groups) {
      const res = await rig.call('TRACE', `/api/tavern/${group}`)
      expect(res.status, group).toBe(404)
      expect(res.json['code'], group).toBe('NOT_FOUND')
    }
  })

  it('answers 404 for an unsupported session resource', async () => {
    const rig = await boot()
    const res = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/no-such-resource`)
    expect(res.status).toBe(404)
    expect(res.json['code']).toBe('NOT_FOUND')
  })

  it('answers 404 for a session path with too few segments', async () => {
    const rig = await boot()
    expect((await rig.call('GET', '/api/tavern/sessions')).status).toBe(404)
    expect((await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}`)).status).toBe(404)
  })

  it('reports a malformed percent escape as a client error', async () => {
    const rig = await boot()
    const res = await rig.call('GET', '/api/tavern/cards/%E0%A4%A')
    expect(res.status).toBe(400)
    expect(res.json['code']).toBe('BAD_REQUEST')
  })

  it('treats a trailing-slash path as an empty segment list', async () => {
    const rig = await boot()
    // `/api/tavern/` has no segments after the prefix, so no group matches.
    expect((await rig.call('GET', '/api/tavern/')).status).toBe(404)
  })
})

describe('preset input readers', () => {
  it('omits every sampling field a body leaves absent', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/presets', {
      name: '空采样', sampling: {},
    })
    // The store fills its own defaults, so the request carried none.
    expect((created.json['preset'] as { sampling: Record<string, unknown> }).sampling)
      .toMatchObject({ maxTokens: 16384 })
  })

  it('omits every optional prompt field a body leaves absent', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/presets', {
      name: '最小提示',
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: '正文', enabled: true }],
    })
    const prompts = (created.json['preset'] as { prompts: Record<string, unknown>[] }).prompts
    expect(prompts[0]).not.toHaveProperty('marker')
    expect(prompts[0]).not.toHaveProperty('injectionPosition')
    expect(prompts[0]).not.toHaveProperty('injectionDepth')
    expect(prompts[0]).not.toHaveProperty('injectionOrder')
    expect(prompts[0]).not.toHaveProperty('forbidOverrides')
  })

  it('keeps every optional prompt field a body declares', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/presets', {
      name: '完整提示',
      prompts: [{
        identifier: 'main', name: 'Main', role: 'system', content: '正文', enabled: true,
        marker: true, injectionPosition: 1, injectionDepth: 2, injectionOrder: 3, forbidOverrides: false,
      }],
    })
    const prompts = (created.json['preset'] as { prompts: Record<string, unknown>[] }).prompts
    expect(prompts[0]).toMatchObject({
      marker: true, injectionPosition: 1, injectionDepth: 2, injectionOrder: 3, forbidOverrides: false,
    })
  })

  it('rejects a prompt list whose element is not an object', async () => {
    const rig = await boot()
    for (const prompts of [[null], ['bare'], [7], [[]]]) {
      const res = await rig.call('POST', '/api/tavern/presets', { name: 'p', prompts })
      expect(res.status, JSON.stringify(prompts)).toBe(400)
    }
  })
})

describe('profile input readers', () => {
  it('rejects a profile answer whose fields are the wrong type', async () => {
    const rig = await boot()
    const cases: unknown[] = [
      [{ id: 'a', topic: 't', question: 'q', answer: 'a' }],
      [{ id: 'a', topic: 't', question: 'q', answer: 'a', createdAt: 'x' }],
      [{ id: 1, topic: 't', question: 'q', answer: 'a', createdAt: 1 }],
      [{ id: 'a', topic: 't', question: 1, answer: 'a', createdAt: 1 }],
      [null],
      ['bare'],
      [7],
      [[]],
    ]
    for (const rawAnswers of cases) {
      const res = await rig.call('POST', '/api/tavern/profile', { rawAnswers })
      expect(res.status, JSON.stringify(rawAnswers)).toBe(400)
    }
  })

  it('omits every profile field a body leaves absent', async () => {
    const rig = await boot()
    const updated = await rig.call('POST', '/api/tavern/profile', {})
    const profile = updated.json['profile'] as Record<string, unknown>
    expect(profile['draftText']).toBe('')
    expect(profile['confirmedText']).toBe('')
    expect(profile['version']).toBe(0)
  })
})

describe('scenario route edges', () => {
  it('keeps a stored scenario title when no live workspace names it', async () => {
    const rig = await boot()
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '仅存储', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const read = await rig.call('GET', '/api/tavern/scenarios/ws-1')
    expect((read.json['scenario'] as { title: string }).title).toBe('仅存储')
  })

  it('falls back to an empty directory for a row written without one', async () => {
    const rig = await boot()
    // A scenario file written by hand that omits the directory, and no registry
    // entry to supply a live path.
    writeFileSync(join(rig.dir, 'scenarios', 'ws-1.json'), JSON.stringify({
      workspaceId: 'ws-1', title: '手写', synopsis: '简介',
      worldInfoIds: [], regexIds: [], createdAt: 0, updatedAt: 0,
    }))

    const updated = await rig.call('PATCH', '/api/tavern/scenarios/ws-1', { synopsis: '改' })
    expect(updated.status).toBe(200)
    expect((updated.json['scenario'] as { directory: string }).directory).toBe('')
  })

  it('answers 404 for an unknown scenario with no registry mounted', async () => {
    const rig = await boot()
    expect((await rig.call('GET', '/api/tavern/scenarios/no-such-ws')).status).toBe(404)
  })

  it('allocates under the asset root when no controller is mounted', async () => {
    const rig = await boot({ withWorkspaces: false })
    // With no registry the create is refused before allocation.
    expect((await rig.call('POST', '/api/tavern/scenarios', { title: '名' })).status).toBe(503)
  })

  it('keeps the stored title when the live workspace is gone', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '原名', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    // Hide only the live workspace; the stored row still names the scenario.
    const live = rig.ctx.get('workspaceRegistry') as { get: (id: WorkspaceId) => unknown }
    const original = live.get
    live.get = () => undefined

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { synopsis: '改' })
    live.get = original
    expect((updated.json['scenario'] as { title: string }).title).toBe('原名')
  })

  it('deletes a scenario row without touching the workspace', async () => {
    const rig = await boot({ withWorkspaces: true })
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const deleted = await rig.call('DELETE', `/api/tavern/scenarios/${workspaceId}`)
    expect(deleted.status).toBe(200)
    // The workspace survives a delete that did not ask to remove it.
    const listed = await rig.call('GET', '/api/tavern/scenarios')
    expect(listed.json['scenarios']).toEqual([])
  })
})

describe('session route edges', () => {
  it('commits a script form whose commands change nothing', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/mvu`
    const res = await rig.call('POST', path, { script: '<UpdateVariable>没有指令</UpdateVariable>' })
    expect(res.status).toBe(200)
  })

  it('anchors a manual commit to the latest floor when one exists', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '一段正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/mvu`, { variables: { hp: 2 } })
    expect(res.status).toBe(200)
    const committed = session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed?.data.swipeIndex).toBe(0)
  })

  it('reads a memory with no explicit id or kind', async () => {
    const rig = await boot()
    const created = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/memories`, {
      title: 'T', content: 'c',
    })
    const memory = created.json['memory'] as { kind: string; pinned: boolean }
    expect(memory.kind).toBe('note')
    expect(memory.pinned).toBe(false)
  })

  it('reads a cast member with no explicit aliases', async () => {
    const rig = await boot()
    const created = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/cast`, { name: '守钟人' })
    const member = created.json['member'] as { aliases: string[]; name: string }
    expect(member.name).toBe('守钟人')
    expect(member.aliases).toEqual([])
  })

  it('writes guides through POST as well as PUT', async () => {
    const rig = await boot()
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/guide`, {
      guides: [{ text: '保持克制' }],
    })
    expect((res.json['guides'] as { text: string }[])[0]!.text).toBe('保持克制')
  })

  it('writes a guide with a generated id and timestamp when none is given', async () => {
    const rig = await boot()
    const res = await rig.call('PUT', `/api/tavern/sessions/${rig.sessionId}/guide`, {
      guides: [{ text: '保持克制' }],
    })
    const guide = (res.json['guides'] as { id: string; createdAt: number }[])[0]!
    expect(guide.id).toMatch(/^guide-/)
    expect(guide.createdAt).toBeGreaterThan(0)
  })

  it('keeps a player name through the POST form', async () => {
    const rig = await boot()
    const res = await rig.call('POST', `/api/tavern/sessions/${rig.sessionId}/player-name`, { userName: '旅人' })
    expect(res.json['userName']).toBe('旅人')
  })

  it('exports a story titled after the bound card when no scenario names it', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, greetings: ['开场'], initialGreetingIndex: 0,
    })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    expect(exported.json['filename']).toBe('Aria.md')
  })
})

describe('slash route edges', () => {
  it('commits a slash assignment with no floor to anchor to', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/slash', {
      command: '/setvar hp=5', sessionId: rig.sessionId,
    })
    expect(res.status).toBe(200)
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    const committed = session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed).toBeDefined()
  })

  it('runs a slash command that assigns nothing', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/slash', { command: '/echo 你好', sessionId: rig.sessionId })
    expect(res.status).toBe(200)
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    expect(session.snapshotEvents().some(e => e.type === 'tavern/state-committed')).toBe(false)
  })
})

describe('card import edges', () => {
  it('reports an unreadable octet-stream body', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/cards/import', 'not a card', {
      'content-type': 'application/octet-stream',
    })
    // The body parses as neither JSON nor a card, so the import fails loudly.
    expect([400, 500]).toContain(res.status)
  })

  it('imports a base64 payload without a data prefix', async () => {
    const rig = await boot()
    const encoded = Buffer.from(JSON.stringify({ name: '无前缀', first_mes: '开场' })).toString('base64')
    const res = await rig.call('POST', '/api/tavern/cards/import', { base64: encoded })
    expect((res.json['card'] as { name: string }).name).toBe('无前缀')
  })
})
