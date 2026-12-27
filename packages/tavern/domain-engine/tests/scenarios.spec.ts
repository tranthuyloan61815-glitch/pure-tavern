import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = 'Reply recorded.'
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

describe('Pure Tavern Scenario model & lifecycle', () => {
  it('allocates unique scenario directories and supports scenario CRUD in TavernAssetStore', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-tavern-scenario-store-'))
    tempDirs.push(base)
    const assetsDir = join(base, 'assets')
    const scenariosRoot = join(base, 'scenarios')
    const store = new TavernAssetStore(assetsDir)
    await store.ensureReady()

    const d1 = await store.allocateScenarioDirectory(scenariosRoot, 'Pale Manor')
    const d2 = await store.allocateScenarioDirectory(scenariosRoot, 'Pale Manor')
    expect(d1).not.toBe(d2)
    expect(d1.startsWith(scenariosRoot)).toBe(true)

    const saved = await store.upsertScenario({
      workspaceId: 'ws-manor',
      title: 'Pale Manor',
      synopsis: 'A gothic mystery.',
      directory: d1,
      defaultCardId: 'card-iris',
      defaultPresetId: 'default-tavern-preset',
      worldInfoIds: ['book-1'],
      regexIds: ['rx-1'],
      scriptId: 'script-1',
    })
    expect(saved.workspaceId).toBe('ws-manor')
    expect((await store.getScenario('ws-manor'))?.synopsis).toBe('A gothic mystery.')
    expect((await store.getScenarioByDirectory(d1))?.workspaceId).toBe('ws-manor')

    const cleared = await store.upsertScenario({
      workspaceId: 'ws-manor',
      title: 'Pale Manor II',
      directory: d1,
      defaultCardId: null,
      scriptId: null,
    })
    expect(cleared.defaultCardId).toBeUndefined()
    expect(cleared.scriptId).toBeUndefined()
    expect((await store.listScenarios()).length).toBe(1)
    expect(await store.deleteScenario('ws-manor')).toBe(true)
    expect(await store.getScenario('ws-manor')).toBeNull()
  })

  it('manages scenarios via /api/tavern/scenarios, auto-binds new sessions, and assembles cardless & card-bound scenarios', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-tavern-scenario-e2e-'))
    tempDirs.push(base)
    const assetsDir = join(base, 'assets')
    const scenariosRoot = join(base, 'scenarios')
    const adapter = new RecordingAdapter()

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

    const workspaceMap = new Map<WorkspaceId, Workspace & { mutableTitle: string; sessions: SessionId[] }>()
    let wsSeq = 0
    ctx.provide('workspaceController', { scenariosDirectory: scenariosRoot } as never)
    ctx.provide('workspaceRegistry', {
      list: () => [...workspaceMap.values()],
      get: (id: WorkspaceId) => workspaceMap.get(id),
      create: async (path: string, title = 'scenario') => {
        const id = WorkspaceId(`ws-${++wsSeq}`)
        const sessions: SessionId[] = []
        const now = new Date().toISOString()
        const ws: Workspace & { mutableTitle: string; sessions: SessionId[] } = {
          id,
          path,
          mutableTitle: title,
          sessions,
          get title() { return this.mutableTitle },
          get sessionIds() { return this.sessions },
          createdAt: now,
          updatedAt: now,
          setTitle: async (next: string) => { ws.mutableTitle = next },
          attachSession: async (sid: SessionId) => { ws.sessions.push(sid) },
          insertSessionBefore: async () => {},
          detachSession: async (sid: SessionId) => {
            const idx = ws.sessions.indexOf(sid)
            if (idx >= 0) ws.sessions.splice(idx, 1)
          },
          status: async () => 'ok',
        }
        workspaceMap.set(id, ws)
        return ws
      },
      delete: async (id: WorkspaceId) => workspaceMap.delete(id),
    } as never)

    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TavernAssetLibrary, { dataDir: assetsDir })
    await ctx.plugin(TavernDomainEngine)
    ctx.llm.registerAdapter(['mock'], adapter)

    const port = ctx.webServer.port!
    const callHttp = (method: string, path: string, body?: Record<string, unknown>) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body)
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
              host: `127.0.0.1:${port}`,
              ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
              })
            })
          },
        )
        req.on('error', reject)
        if (payload !== undefined) req.write(payload)
        req.end()
      })

    try {
      const card = await ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
        name: 'Iris',
        description: 'Clockmaker at Pale Manor.',
        first_mes: 'Tick-tock goes the manor clock.',
      })))
      await ctx.tavernAssets.store.upsertWorldBook({
        id: 'manor-lore',
        name: 'Manor Archive',
        enabled: false,
        entries: [{
          id: 'manor-clue',
          comment: 'Manor Secret',
          keys: ['clock'],
          secondaryKeys: [],
          content: 'The clock tower conceals the hidden vault.',
          enabled: true,
          constant: false,
          selective: false,
          selectiveLogic: 0,
          order: 10,
          depth: 4,
          position: 'before_char',
          role: 'system',
          probability: 100,
        }],
      })
      await ctx.tavernAssets.store.updateUserProfile({
        confirmedText: 'Prefers atmospheric slow-burn mystery.',
        defaultEnabledNewGames: true,
        confirm: true,
      })

      const createdRes = await callHttp('POST', '/api/tavern/scenarios', {
        title: '苍白庄园',
        synopsis: 'Storm clouds gather over the manor.',
        defaultCardId: card.cardId,
        defaultPresetId: 'default-tavern-preset',
        worldInfoIds: ['manor-lore'],
        rawScriptText: 'Act One: The brass clock stops at midnight.',
      })
      expect(createdRes.status).toBe(201)
      const wsInfo = createdRes.json['workspace'] as { workspaceId: string; path: string }
      expect(wsInfo.path.startsWith(scenariosRoot)).toBe(true)

      // 重名冲突返回 409
      const dupRes = await callHttp('POST', '/api/tavern/scenarios', { title: '苍白庄园' })
      expect(dupRes.status).toBe(409)
      expect(dupRes.json['code']).toBe('SCENARIO_NAME_CONFLICT')

      // 为有卡剧本创建新会话并触发绑定钩子
      const wsObj = workspaceMap.get(WorkspaceId(wsInfo.workspaceId))!
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('scenario-sess-1'),
        meta: { cwd: wsObj.path },
        agentOptions: { provider: 'mock', model: 'mock-rp' },
      })
      wsObj.sessions.push(agent.id)
      await ctx.parallel('api-session/workspace-attached', { session: agent.session, workspace: wsObj })

      const events = agent.session.snapshotEvents()
      expect(events.some(e => e.type === 'tavern/card-bound' && e.data.cardId === card.cardId)).toBe(true)
      const greetingEvent = events.find(e => e.type === 'tavern/greeting')
      expect(greetingEvent).toBeDefined()
      expect(agent.session.surface.nodes).toContain(greetingEvent!.seq)
      expect((await ctx.tavernAssets.store.getSessionUserProfile(agent.id))?.frozenText)
        .toBe('Prefers atmospheric slow-burn mystery.')

      const idle1 = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Inspect the clock.' }], source: { kind: 'user' } }))
      await idle1

      const sys1 = adapter.requests[0]!.messages
        .filter(m => m.role === 'system')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(sys1).toContain('Clockmaker at Pale Manor.')
      expect(sys1).toContain('Storm clouds gather over the manor.')
      expect(sys1).toContain('Prefers atmospheric slow-burn mystery.')
      // Dynamic keyword World Info and script prompts ride in trailing
      // user-role instructions after history to preserve KV prompt caching.
      const tail1 = adapter.requests[0]!.messages
        .filter(m => m.role === 'user')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(tail1).toContain('clock tower conceals the hidden vault.')
      expect(tail1).toContain('brass clock stops at midnight.')

      // 创建无角色卡的纯剧本会话并确认一样参与动态组装
      const cardlessRes = await callHttp('POST', '/api/tavern/scenarios', {
        title: '雾夜独白',
        synopsis: 'Cardless freeform detective chronicle.',
        rawScriptText: 'Prologue: Neon rain floods the alley.',
      })
      expect(cardlessRes.status).toBe(201)
      const ws2Info = cardlessRes.json['workspace'] as { workspaceId: string; path: string }
      const ws2Obj = workspaceMap.get(WorkspaceId(ws2Info.workspaceId))!
      const { agent: agent2 } = await ctx.agents.create({
        sessionId: SessionId('scenario-sess-2'),
        meta: { cwd: ws2Obj.path },
        agentOptions: { provider: 'mock', model: 'mock-rp' },
      })
      ws2Obj.sessions.push(agent2.id)
      await ctx.parallel('api-session/workspace-attached', { session: agent2.session, workspace: ws2Obj })
      const idle2 = waitForIdle(ctx, agent2)
      agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'Look down the alley.' }], source: { kind: 'user' } }))
      await idle2

      const req2 = adapter.requests.find(r =>
        r.messages.some(m => m.role === 'user' && m.content.some(c => c.type === 'text' && c.text.includes('Look down the alley.'))),
      )
      expect(req2).toBeDefined()
      if (req2 === undefined) throw new Error('expected req2')
      const sys2 = req2.messages
        .filter(m => m.role === 'system')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(sys2).toContain('Cardless freeform detective chronicle.')
      const tail2 = req2.messages
        .filter(m => m.role === 'user')
        .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
        .join('\n')
      expect(tail2).toContain('Neon rain floods the alley.')

      // 更新剧本标题联动重命名 Workspace
      const updRes = await callHttp('POST', `/api/tavern/scenarios/${wsInfo.workspaceId}`, {
        title: '苍白庄园·终章',
        synopsis: 'Updated synopsis',
      })
      expect(updRes.status).toBe(200)
      expect(wsObj.title).toBe('苍白庄园·终章')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
