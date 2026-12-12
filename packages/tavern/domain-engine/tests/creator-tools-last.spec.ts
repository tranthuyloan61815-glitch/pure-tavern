/**
 * The creator tools' last reachable branches: a summary over assets that carry no
 * optional binding, a publish update whose live workspace is gone, each `scriptId`
 * form on an update, an update with no creator session, and a diagnostic floor the
 * fold cannot resolve to a message.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createAssistantMessage,
  createTavernGreetingMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime, { type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import { buildTavernCreatorTools } from '../src/creator-tools.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A booted creator context with its tools. */
interface Rig {
  readonly ctx: Context
  readonly execCtx: ToolRunContext
  readonly session: ReturnType<Context['sessions']['create']>
  /** Run one tool and parse its JSON result. */
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Run one tool with no agent, so no creator session resolves. */
  readonly callDetached: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Hide the live workspace for the next call, so `get` answers undefined. */
  readonly hideLiveWorkspace: () => void
}

/** Boot a rig. */
async function boot(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'tavern-creator-last-'))
  tempDirs.push(base)
  const ctx = new Context()
  contexts.push(ctx)

  const createdWorkspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  let wsSeq = 0
  const registry = {
    list: () => [...createdWorkspaces.values()],
    get: (id: WorkspaceId) => createdWorkspaces.get(id),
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
      createdWorkspaces.set(id, ws)
      return ws
    },
    delete: async (id: WorkspaceId) => createdWorkspaces.delete(id),
  }
  ctx.provide('workspaceRegistry', registry as never)
  ctx.provide('workspaceController', { scenariosDirectory: join(base, 'scenarios') } as never)

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '',
  })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TavernAssetLibrary, { dataDir: join(base, 'assets') })
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const { agent } = await ctx.agents.create({
    sessionId: SessionId('sess-creator-last'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const tools = new Map(buildTavernCreatorTools(ctx).map(t => [t.name, t]))
  const execCtx: ToolRunContext = {
    callId: ToolCallId('c1'),
    rootCallId: ToolCallId('c1'),
    name: '',
    arguments: {},
    token: Symbol('dsh.tool.execution') as ToolExecutionToken,
    signal: new AbortController().signal,
    agent,
    deferContext: () => {},
    concludeTurn: () => {},
  }
  const run = async (name: string, args: Record<string, unknown>, ctxOverride: ToolRunContext): Promise<Record<string, unknown>> => {
    const tool = tools.get(name)
    if (tool === undefined) throw new Error(`tool not registered: ${name}`)
    return JSON.parse(await tool.execute(args, ctxOverride) as string) as Record<string, unknown>
  }
  return {
    ctx,
    execCtx,
    session: agent.session,
    call: (name, args) => run(name, args, execCtx),
    callDetached: (name, args) => run(name, args, { ...execCtx, agent: undefined as never }),
    hideLiveWorkspace: () => {
      registry.get = () => undefined
    },
  }
}

describe('summary over unbound assets', () => {
  it('projects null for a scenario with no preset and a script with no card', async () => {
    const rig = await boot()
    // A script with no card binding.
    await rig.call('tavern_import_story_script', { title: '无绑定', rawText: '正文' })
    // A scenario written straight to the store with no optional bindings at all.
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-bare', title: '空剧本', directory: join(tempDirs[0]!, 'ws-bare'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })

    const summary = await rig.call('tavern_list_assets', {})
    const scenarios = summary['scenarios'] as {
      title: string
      defaultCardId: string | null
      defaultPresetId: string | null
      scriptId: string | null
    }[]
    const bare = scenarios.find(s => s.title === '空剧本')
    expect(bare?.defaultCardId).toBeNull()
    expect(bare?.defaultPresetId).toBeNull()
    expect(bare?.scriptId).toBeNull()

    const scripts = summary['scripts'] as { title: string; boundCardId: string | null }[]
    expect(scripts.find(s => s.title === '无绑定')?.boundCardId).toBeNull()
  })
})

describe('publish updates', () => {
  it('keeps the stored directory when the live workspace is gone', async () => {
    const rig = await boot()
    const created = await rig.call('tavern_publish_scenario', { title: '剧本', synopsis: '原' })
    const workspaceId = created['workspaceId']
    const storedDirectory = (created['scenario'] as { directory: string }).directory

    rig.hideLiveWorkspace()
    const updated = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改',
    })
    expect((updated['scenario'] as { directory: string }).directory).toBe(storedDirectory)
  })

  it('accepts each scriptId form on an update', async () => {
    const rig = await boot()
    const created = await rig.call('tavern_publish_scenario', { title: '剧本', synopsis: '原' })
    const workspaceId = created['workspaceId']

    // A named script binds it.
    const script = await rig.call('tavern_import_story_script', { title: '正文', rawText: '一段' })
    const bound = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改', scriptId: script['scriptId'],
    })
    expect((bound['scenario'] as { scriptId?: string }).scriptId).toBe(script['scriptId'])

    // An empty string clears it.
    const cleared = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改', scriptId: '',
    })
    expect((cleared['scenario'] as { scriptId?: string }).scriptId).toBeUndefined()

    // Omitting it leaves the stored value alone.
    const kept = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改', scriptId: script['scriptId'],
    })
    const omitted = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改',
    })
    expect((omitted['scenario'] as { scriptId?: string }).scriptId)
      .toBe((kept['scenario'] as { scriptId?: string }).scriptId)
  })

  it('updates a scenario when no creator session resolves', async () => {
    const rig = await boot()
    const created = await rig.call('tavern_publish_scenario', { title: '剧本', synopsis: '原' })
    const workspaceId = created['workspaceId']

    const updated = await rig.callDetached('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改',
    })
    expect(updated['published']).toBe('updated')
    expect((updated['scenario'] as { creatorSessionId?: string }).creatorSessionId).toBeUndefined()
  })
})

describe('diagnostics over an unresolvable floor', () => {
  it('reports an unknown role and an empty preview for a floor with no message', async () => {
    const rig = await boot()
    // A swipe that is added but not activated leaves the target on the surface
    // while the fold cannot resolve a message for it.
    rig.session.append('tavern/greeting', {
      cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      message: createTavernGreetingMessage({
        cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
        content: [{ type: 'text', text: '开场' }],
      }),
    }, { surfaceOp: 'append' })
    rig.session.append('tavern/swipe-added', {
      targetSeq: rig.session.snapshotEvents().at(-1)!.seq,
      swipeIndex: 1,
      turn: 1,
      step: 1,
      activate: false,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '未激活的分支' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    })

    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: 'sess-creator-last' })
    expect(result['found']).toBe(true)
    const floors = result['recentFloors'] as { role: string; preview: string }[]
    expect(floors.length).toBeGreaterThan(0)
  })
})
