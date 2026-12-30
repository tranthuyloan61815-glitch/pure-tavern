/**
 * The domain engine's five lifecycle hooks: request assembly, sampling overrides,
 * turn-end settlement, workspace attach, and the preset that opts a session out
 * of all of them. Each is driven through a real agent turn so the waterfall, the
 * session log, and the asset store agree.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'
import { SCENARIO_CREATOR_PRESET_ID } from '../src/preset-ids.ts'

/** An adapter that records every request and answers a scripted text. */
class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  outputs: string[] = ['Okay.']

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = this.outputs.shift() ?? 'Okay.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    // 前台空闲时演员表仍可能正在写入，先等结算结束再释放服务与临时目录。
    const runner = ctx.get('tavern')?.backgroundRunner
    if (runner) await Promise.all(ctx.sessions.list().map(session => runner.waitForSettlement(session.id)))
    await ctx.fiber.dispose()
  }
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A booted engine with an adapter and a session. */
interface Rig {
  readonly ctx: Context
  readonly adapter: RecordingAdapter
  readonly sessionId: string
  /** Workspaces the registry lists; a test may push to it after boot. */
  readonly workspaceList: { id: WorkspaceId; path: string; title: string; sessionIds: string[] }[]
  /** Run one turn and resolve when the agent returns to idle. */
  readonly runTurn: (text: string) => Promise<void>
  /** Regenerate one floor as a swipe and resolve when the agent returns to idle. */
  readonly regenerate: (targetSeq: SessionSeq, swipeIndex: number) => Promise<void>
  /** Every event of one type the session holds, with its payload as a record. */
  readonly events: (type: string) => readonly { readonly data: Record<string, unknown> }[]
}

/**
 * Boot a rig.
 * @param options - Which optional services to provide.
 * @returns The rig.
 */
async function boot(options: {
  readonly withWorkspaces?: boolean
  readonly withPresets?: boolean
  /** What the preset registry answers for every session. */
  readonly recordedPreset?: string
  /** A workspace the registry reports as owning one session. */
  readonly owningWorkspace?: {
    readonly id: string
    readonly path: string
    readonly title: string
    readonly sessionId: string
  }
} = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-hooks-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)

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
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })

  const workspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  const workspaceList: { id: WorkspaceId; path: string; title: string; sessionIds: string[] }[] = []
  if (options.withWorkspaces === true) {
    ctx.provide('workspaceRegistry', {
      list: () => [...workspaces.values(), ...workspaceList],
      get: (id: WorkspaceId) => workspaces.get(id),
      create: async (path: string, title = 'scenario') => {
        const id = WorkspaceId('ws-1')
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

  if (options.withPresets === true) {
    ctx.provide('agentPresets', {
      presetForSession: () => options.recordedPreset,
    } as never)
  }

  await ctx.plugin(TavernDomainEngine)
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)

  const sessionId = `hooks-${tempDirs.length}`
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(sessionId),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const runTurn = async (text: string): Promise<void> => {
    const idle = new Promise<void>((resolve) => {
      const stop = ctx.on('agent/status', ({ agent: target, status }) => {
        if (target === agent && status === 'idle') { stop(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await idle
  }
  const regenerate = async (targetSeq: SessionSeq, swipeIndex: number): Promise<void> => {
    const idle = new Promise<void>((resolve) => {
      const stop = ctx.on('agent/status', ({ agent: target, status }) => {
        if (target === agent && status === 'idle') { stop(); resolve() }
      })
    })
    // The loop turns this trigger into a swipe settlement on the target floor.
    agent.followup(createUserMessage({
      content: [],
      source: { kind: 'tavern-trigger', mode: 'regenerate', targetSeq, swipeIndex },
    }))
    await idle
  }
  const events = (type: string): readonly { readonly data: Record<string, unknown> }[] =>
    agent.session.snapshotEvents()
      .filter(e => e.type === type)
      .map(e => ({ data: e.data as Record<string, unknown> }))
  return { ctx, adapter, sessionId, workspaceList, runTurn, regenerate, events }
}

/** Build a workspace the attach hook can read. */
function stubWorkspace(id: WorkspaceId, path: string): Workspace {
  return {
    id, path, title: '剧本', sessionIds: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    setTitle: async () => {},
    attachSession: async () => {},
    insertSessionBefore: async () => {},
    detachSession: async () => {},
    status: async () => 'ok',
  }
}

describe('agent/assemble-request', () => {  it('injects the card prompt and returns the base messages for a creator session', async () => {
  const rig = await boot()
  const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
    name: 'Seraphina', description: 'Keeper of the Belltower.', first_mes: 'The bells chime.',
  })))
  const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
  session.append('tavern/card-bound', {
    cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
    greetings: [...card.greetings], initialGreetingIndex: 0,
  })

  await rig.runTurn('Give me the key.')
  const system = rig.adapter.requests[0]!.messages
    .filter(m => m.role === 'system')
    .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
    .join('\n')
  expect(system).toContain('Keeper of the Belltower.')

  // The same session under the creator preset keeps the authoring persona.
  rig.adapter.requests.length = 0
  session.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
  await rig.runTurn('Draft a card.')
  const creatorSystem = rig.adapter.requests[0]!.messages
    .filter(m => m.role === 'system')
    .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
    .join('\n')
  expect(creatorSystem).not.toContain('Keeper of the Belltower.')
})

it('commits a macro assignment the assembled prompt performed', async () => {
  const rig = await boot()
  const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
    name: 'Aria', description: '设定', first_mes: '开场',
  })))
  const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
  session.append('tavern/card-bound', {
    cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
    greetings: [...card.greetings], initialGreetingIndex: 0,
  })

  // Only the newest transcript message may assign variables, so the macro sits
  // in the turn the player just sent.
  await rig.runTurn('继续{{setvar::gold::7}}')
  const committed = rig.events('tavern/state-committed')
  expect(committed.some(e => String(e.data.summary).startsWith('Macro assignment:'))).toBe(true)
  expect(committed[0]!.data.variables).toEqual({ gold: 7 })
})

it('logs the timed-state windows the turn evaluated against', async () => {
  const rig = await boot()
  const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
    name: 'Aria', description: '设定', first_mes: '开场',
    character_book: {
      entries: [{
        uid: 1, keys: ['key'], content: 'sticky lore', enabled: true,
        sticky: 2, cooldown: 3,
      }],
    },
  })))
  const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
  session.append('tavern/card-bound', {
    cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
    greetings: [...card.greetings], initialGreetingIndex: 0,
  })

  await rig.runTurn('key')
  const timed = rig.events('tavern/world-timed-state')
  expect(timed.length).toBeGreaterThan(0)
  expect(timed[0]!.data.entries).toBeDefined()
})
})

describe('agent/request', () => {
  it('layers the bound preset sampling without altering the route', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const preset = await rig.ctx.tavernAssets.store.upsertPreset({
      name: '采样', sampling: { temperature: 0.25, maxTokens: 321, stop: ['END'] },
    })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })

    await rig.runTurn('继续。')
    const request = rig.adapter.requests[0]!
    expect(request.temperature).toBe(0.25)
    expect(request.maxTokens).toBe(321)
    expect(request.stop).toEqual(['END'])
    // The route itself is untouched.
    expect(request.provider).toBe('mock')
    expect(request.model).toBe('mock')
  })

  it('returns the request untouched for an unbound session and a creator preset', async () => {
    const rig = await boot()
    await rig.runTurn('无绑定。')
    // Nothing bound, so the sampling layer adds nothing.
    expect(rig.adapter.requests[0]!.stop).toBeUndefined()

    rig.adapter.requests.length = 0
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
    await rig.runTurn('创作。')
    expect(rig.adapter.requests[0]!.stop).toBeUndefined()
  })

  it('reads the preset a scenario names when no card is bound', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-scenario-'))
    tempDirs.push(dir)
    const scenarioDir = join(dir, 'ws-1')
    await mkdir(scenarioDir, { recursive: true })
    const rig = await boot({ withWorkspaces: true })
    const preset = await rig.ctx.tavernAssets.store.upsertPreset({
      name: '剧本采样', sampling: { temperature: 0.6 },
    })
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: scenarioDir,
      defaultCardId: null, defaultPresetId: preset.id, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    // The scenario is found through the workspace that owns the session.
    rig.workspaceList.push({
      id: WorkspaceId('ws-1'), path: scenarioDir, title: '剧本', sessionIds: [rig.sessionId],
    })

    await rig.runTurn('继续。')
    expect(rig.adapter.requests[0]!.temperature).toBe(0.6)
  })
})

describe('agent/turn-stopping', () => {
  it('commits inline MVU commands and warns about the rejected ones', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    rig.adapter.outputs = ['正文<UpdateVariable>_.set("gold", 5)\n_.set("__proto__.x", 1)</UpdateVariable>']

    await rig.runTurn('继续。')
    const committed = rig.events('tavern/state-committed')
    expect(committed).toHaveLength(1)
    expect(committed[0]!.data.variables).toEqual({ gold: 5 })
  })

  it('does nothing for a turn with no floor or nothing bound', async () => {
    const rig = await boot()
    rig.adapter.outputs = ['没有变量的正文']
    await rig.runTurn('继续。')
    expect(rig.events('tavern/state-committed')).toEqual([])
    expect(rig.events('tavern/background-status')).toEqual([])
  })

  it('skips a creator session entirely', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    session.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
    rig.adapter.outputs = ['正文<UpdateVariable>_.set("gold", 5)</UpdateVariable>']

    await rig.runTurn('创作。')
    expect(rig.events('tavern/state-committed')).toEqual([])
  })

  it('新增助手楼层推进剧本，原地续写第零个候选不再推进', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const script = await rig.ctx.tavernAssets.store.importScript({
      title: '长篇', rawText: Array.from({ length: 6 }, () => '字'.repeat(900)).join('\n\n'),
      boundCardId: card.cardId,
    })
    expect(script.chunkCount).toBeGreaterThan(2)

    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    rig.adapter.outputs = ['一段正文']
    await rig.runTurn('继续。')

    const { store } = rig.ctx.tavernAssets
    expect(await store.getSessionScriptCursor(session.id, script.id)).toBe(1)
    expect(await store.getScript(script.id)).toEqual(script)
    await rig.ctx.tavern.backgroundRunner.waitForSettlement(session.id)
    const floor = session.snapshotEvents().findLast(e => e.type === 'assistant/message')
    const agent = rig.ctx.agents.get(session.id)
    if (!floor || !agent) throw new Error('缺少可续写楼层')
    rig.adapter.outputs = ['续写内容']
    agent.followup(createUserMessage({
      content: [], source: { kind: 'tavern-trigger', mode: 'continue', targetSeq: floor.seq, swipeIndex: 0 },
    }))
    await agent.whenIdle()
    expect(session.snapshotEvents().some(e => e.type === 'tavern/message-edited' && e.data.targetSeq === floor.seq)).toBe(true)
    expect(await store.getSessionScriptCursor(session.id, script.id)).toBe(1)
    expect(await store.getScript(script.id)).toEqual(script)
  })

  it('triggers the background settlement and candidates', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    rig.adapter.outputs = ['一段正文', '{"posture":{"summary":"Aria 站着"}}', '{"candidates":[{"kind":"action","text":"推门"}]}']

    await rig.runTurn('继续。')
    // The runner records its own status events even when the model answer fails.
    const statuses = rig.events('tavern/background-status')
    expect(statuses.some(e => e.data.task === 'settlement')).toBe(true)
  })
})

describe('api-session/workspace-attached', () => {
  it('binds the scenario card, greeting, and profile on a new session', async () => {
    const rig = await boot({ withWorkspaces: true })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场白',
    })))
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(tempDirs[0]!, 'ws-1'),
      defaultCardId: card.cardId, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })

    const session = rig.ctx.sessions.create(SessionId('attached-1'))
    await rig.ctx.parallel('api-session/workspace-attached', {
      session,
      workspace: stubWorkspace(WorkspaceId('ws-1'), join(tempDirs[0]!, 'ws-1')),
    })

    const bound = session.snapshotEvents().find(e => e.type === 'tavern/card-bound')
    expect(bound?.data.cardId).toBe(card.cardId)
    const greeting = session.snapshotEvents().find(e => e.type === 'tavern/greeting')
    expect(greeting?.data.greetingIndex).toBe(0)
    // The profile snapshot is frozen for the new session.
    expect(await rig.ctx.tavernAssets.store.getSessionUserProfile(session.id)).not.toBeNull()
  })

  it('does nothing for a workspace with no scenario or a creator session', async () => {
    const rig = await boot({ withWorkspaces: true })
    const bare = rig.ctx.sessions.create(SessionId('attached-bare'))
    await rig.ctx.parallel('api-session/workspace-attached', {
      session: bare,
      workspace: stubWorkspace(WorkspaceId('ws-none'), '/tmp/none'),
    })
    expect(bare.snapshotEvents().some(e => e.type === 'tavern/card-bound')).toBe(false)

    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(tempDirs[0]!, 'ws-1'),
      defaultCardId: card.cardId, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const creator = rig.ctx.sessions.create(SessionId('attached-creator'))
    creator.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
    await rig.ctx.parallel('api-session/workspace-attached', {
      session: creator,
      workspace: stubWorkspace(WorkspaceId('ws-1'), join(tempDirs[0]!, 'ws-1')),
    })
    expect(creator.snapshotEvents().some(e => e.type === 'tavern/card-bound')).toBe(false)
  })

  it('leaves a session that already bound a card alone and keeps an existing snapshot', async () => {
    const rig = await boot({ withWorkspaces: true })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const other = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Bob', description: '另一张', first_mes: '另一开场',
    })))
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(tempDirs[0]!, 'ws-1'),
      defaultCardId: card.cardId, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })

    const session = rig.ctx.sessions.create(SessionId('attached-existing'))
    session.append('tavern/card-bound', {
      cardId: other.cardId, cardName: other.name, cardRevisionId: other.cardRevisionId,
      greetings: [...other.greetings], initialGreetingIndex: 0,
    })
    await rig.ctx.tavernAssets.store.freezeUserProfileForSession(session.id)
    const first = await rig.ctx.tavernAssets.store.getSessionUserProfile(session.id)

    await rig.ctx.parallel('api-session/workspace-attached', {
      session,
      workspace: stubWorkspace(WorkspaceId('ws-1'), join(tempDirs[0]!, 'ws-1')),
    })

    // The existing binding is untouched and the snapshot was not re-frozen.
    expect(session.snapshotEvents().filter(e => e.type === 'tavern/card-bound')).toHaveLength(1)
    expect(await rig.ctx.tavernAssets.store.getSessionUserProfile(session.id)).toEqual(first)
  })

  it('skips a scenario whose default card no longer exists', async () => {
    const rig = await boot({ withWorkspaces: true })
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(tempDirs[0]!, 'ws-1'),
      defaultCardId: 'no-such-card', defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    const session = rig.ctx.sessions.create(SessionId('attached-missing-card'))
    await rig.ctx.parallel('api-session/workspace-attached', {
      session,
      workspace: stubWorkspace(WorkspaceId('ws-1'), join(tempDirs[0]!, 'ws-1')),
    })
    expect(session.snapshotEvents().some(e => e.type === 'tavern/card-bound')).toBe(false)
    // The profile is still frozen even when the card is gone.
    expect(await rig.ctx.tavernAssets.store.getSessionUserProfile(session.id)).not.toBeNull()
  })
})

describe('resolveSessionAgentPreset', () => {
  it('reads the registry before falling back to the session event', async () => {
    const rig = await boot({ withPresets: true })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    // The registry answers undefined, so the event fallback decides.
    session.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
    rig.adapter.outputs = ['正文']
    await rig.runTurn('继续。')
    // A creator session skips the settlement entirely.
    expect(rig.events('tavern/background-status')).toEqual([])
  })

  it('reads a preset the registry records for the session', async () => {
    const rig = await boot({ withPresets: true, recordedPreset: SCENARIO_CREATOR_PRESET_ID })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    rig.adapter.outputs = ['正文']
    await rig.runTurn('继续。')
    // The registry answer wins, so no event fallback and no settlement.
    expect(rig.events('tavern/background-status')).toEqual([])
  })
})

describe('hook edge branches', () => {
  it('records a macro commit with a swipe index and a removed variable', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    // A state the later macro assignment removes, so the commit carries a before
    // and an after for one path and a removal for the other.
    session.append('tavern/state-committed', {
      targetSeq: SessionSeq(0), swipeIndex: 0, variables: { gold: 3, gone: 1 },
      summary: '种子', changes: [],
    })

    await rig.runTurn('继续{{addvar::gold::2}}{{deletevar::gone}}')
    const macro = rig.events('tavern/state-committed').find(e => String(e.data.summary).startsWith('Macro assignment:'))
    expect(macro).toBeDefined()
    expect(macro?.data.variables).toEqual({ gold: 5 })
    // No assistant floor exists yet, so the commit carries no swipe index.
    expect(macro?.data.swipeIndex).toBeUndefined()
  })

  it('records no commit when every macro assignment is rejected', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })

    // An unsafe path and a removal of an absent path both apply nothing, so the
    // commit the hook would record does not exist.
    await rig.runTurn('继续{{setvar::__proto__.x::1}}{{deletevar::absent}}')
    expect(rig.events('tavern/state-committed')).toEqual([])
  })

  it('records no commit when every inline MVU command is rejected', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    // An unsafe path and a removal of an absent path both parse into commands
    // that apply nothing, so the turn-end commit does not exist.
    rig.adapter.outputs = ['正文<UpdateVariable>_.set("__proto__.x", 1)\n_.remove("absent")</UpdateVariable>']
    await rig.runTurn('继续。')
    expect(rig.events('tavern/state-committed')).toEqual([])
  })

  it('commits a removal diff that carries no after value', async () => {
    const rig = await boot()
    // The card's own `[initvar]` seeds the variable, so one turn can remove it.
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
      character_book: {
        entries: [{ uid: 'init', comment: '[initvar]', content: '{"gold": 10}', enabled: false }],
      },
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    rig.adapter.outputs = ['正文<UpdateVariable>_.remove("gold")</UpdateVariable>']
    await rig.runTurn('继续。')

    const removal = rig.events('tavern/state-committed')
      .flatMap(e => e.data['changes'] as { kind: string; path: string; after?: unknown }[])
      .find(c => c.kind === 'remove' && c.path === 'gold')
    expect(removal).toBeDefined()
    expect(removal).not.toHaveProperty('after')
  })

  it('does not advance a script cursor on a swiped floor', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const script = await rig.ctx.tavernAssets.store.importScript({
      title: '长篇', rawText: `${'字'.repeat(600)}\n\n${'字'.repeat(600)}\n\n${'字'.repeat(600)}`,
      boundCardId: card.cardId,
    })
    expect(script.chunkCount).toBeGreaterThan(1)

    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    // A floor the turn appended, then a swipe that makes the latest floor a
    // re-rolled version rather than the forward one.
    rig.adapter.outputs = ['第一段正文', '重掷的正文']
    await rig.runTurn('继续。')
    const { store } = rig.ctx.tavernAssets
    expect(await store.getSessionScriptCursor(session.id, script.id)).toBe(1)
    // Regenerating that floor makes the latest one a re-rolled version.
    const floor = session.snapshotEvents().findLast(e => e.type === 'assistant/message')!
    await rig.regenerate(floor.seq, 1)

    expect(await store.getSessionScriptCursor(session.id, script.id)).toBe(1)
    expect(await store.getScript(script.id)).toEqual(script)
  })

  it('leaves the request untouched when the preset declares no override', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    // Every field is present but not a usable number, so no override applies.
    const preset = await rig.ctx.tavernAssets.store.upsertPreset({
      name: '无效采样', sampling: { temperature: Number.NaN, maxTokens: 0, stop: [7 as never] },
    })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })

    await rig.runTurn('继续。')
    const request = rig.adapter.requests[0]!
    // The layer added nothing, so the agent's own sampling stands.
    expect(request.maxTokens).not.toBe(0)
    expect(request.stop).toBeUndefined()
  })

  it('runs the World Info prescreen for a large candidate set', async () => {
    const rig = await boot()
    const entries = Array.from({ length: 20 }, (_, i) => ({
      uid: `e${i}`, keys: [`key${i}`], content: `lore ${i}`, enabled: true,
    }))
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
      character_book: { entries },
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    // The prescreen asks the background model, which answers no id.
    rig.adapter.outputs = ['正文', '{"ids":[]}']
    await rig.runTurn('key1')
    expect(rig.events('tavern/background-status').some(e => e.data.task === 'settlement')).toBe(true)
  })

  it('skips a turn whose latest floor carries no text', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    // A floor whose only block is an image has no text to settle against.
    rig.adapter.outputs = ['']
    await rig.runTurn('继续。')
    expect(rig.events('tavern/state-committed')).toEqual([])
  })

  it('skips candidate generation when the setting is off', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    session.append('tavern/settings-updated', { autoCandidates: false, updatedAt: 1 })
    rig.adapter.outputs = ['一段正文']
    await rig.runTurn('继续。')

    const statuses = rig.events('tavern/background-status')
    expect(statuses.some(e => e.data.task === 'settlement')).toBe(true)
    expect(statuses.some(e => e.data.task === 'candidates')).toBe(false)
  })

  it('binds the scenario regex ids and skips a blank first greeting', async () => {
    const rig = await boot({ withWorkspaces: true })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '   ',
    })))
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(tempDirs[0] ?? tmpdir(), 'ws-1'),
      defaultCardId: card.cardId, defaultPresetId: null,
      worldInfoIds: ['wi-1'], regexIds: ['rx-1'], scriptId: null,
    })

    const session = rig.ctx.sessions.create(SessionId('attached-regex'))
    await rig.ctx.parallel('api-session/workspace-attached', {
      session,
      workspace: stubWorkspace(WorkspaceId('ws-1'), '/tmp/ws-1'),
    })

    const bound = session.snapshotEvents().find(e => e.type === 'tavern/card-bound')
    expect(bound?.data.worldInfoIds).toEqual(['wi-1'])
    expect(bound?.data.regexIds).toEqual(['rx-1'])
    // A blank first greeting writes no greeting floor.
    expect(session.snapshotEvents().some(e => e.type === 'tavern/greeting')).toBe(false)
  })

  it('syncs preset reasoningEffort overrides via agent.model.select without throwing in agent/request', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const preset = await rig.ctx.tavernAssets.store.upsertPreset({
      name: '低推理预设',
      sampling: { temperature: 0.6, maxTokens: 4096, reasoningEffort: 'low' },
    })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0, presetId: preset.id,
    })

    rig.adapter.outputs = ['第一段正文', '第二段正文', '第三段正文']
    await rig.runTurn('你好')
    const agent = rig.ctx.agents.get(SessionId(rig.sessionId))!
    expect(agent.model.current()?.reasoningEffort).toBe('low')
    const selectionEvents = rig.events('model/selection')
    expect(selectionEvents.some(e => e.data.reasoningEffort === 'low')).toBe(true)
    await rig.runTurn('继续')
    const lastReq = rig.adapter.requests.at(-1)
    expect(lastReq?.maxTokens).toBe(4096)

    // A manual switch by the user must not be overwritten back to the preset default.
    const current = agent.model.current()!
    agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: 'high' as never })
    await rig.runTurn('再继续')
    expect(agent.model.current()?.reasoningEffort).toBe('high')

    // Unchanged empty timed-state snapshots should not spam the session log.
    expect(rig.events('tavern/world-timed-state').length).toBeLessThanOrEqual(1)
  })

  it('skips settlement and candidate generation when upstream gateway returns a sensitive-input block', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', description: '设定', first_mes: '开场',
    })))
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })

    rig.adapter.outputs = ['抱歉，系统检测到您当前输入的信息存在敏感内容，我无法响应您的请求，请检查后重新输入。']
    await rig.runTurn('你好')

    const statuses = rig.events('tavern/background-status')
    expect(statuses.some(e => (
      e.data.task === 'settlement'
      && e.data.status === 'failed'
      && typeof e.data.error === 'string'
      && e.data.error.startsWith('UPSTREAM_CONTENT_BLOCKED')
    ))).toBe(true)
    expect(statuses.some(e => e.data.task === 'candidates')).toBe(false)
    expect(rig.events('tavern/posture-updated')).toEqual([])
    expect(rig.events('tavern/candidates-ready')).toEqual([])
  })
})
