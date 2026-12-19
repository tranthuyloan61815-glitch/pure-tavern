/**
 * Roleplay agents inherit every global tool in the composition. The tavern
 * service hides the harness coding tools from roleplay sessions only, leaving
 * the tavern recall tools and every coding preset untouched.
 */
import { mkdtemp, rm } from 'node:fs/promises'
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
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'
import { ROLEPLAY_AGENT_PRESET_ID, SCENARIO_CREATOR_PRESET_ID } from '../src/preset-ids.ts'

/** An adapter that records every request and answers a scripted text. */
class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = 'Okay.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A minimal global tool the runtime can offer to any agent. */
function stubTool(name: string) {
  return defineTool({
    name,
    description: `Stub ${name}.`,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => name,
  })
}

/**
 * Boot the tavern domain engine over a real agent loop.
 * @param options - preset reported for sessions and which global tools exist.
 * @returns The context, adapter, and created agent.
 */
async function boot(options: {
  readonly recordedPreset?: string
  readonly globalTools?: readonly string[]
}) {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-surface-'))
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
  for (const name of options.globalTools ?? []) ctx.tools.register(stubTool(name))
  ctx.provide('agentPresets', {
    presetForSession: () => options.recordedPreset,
  } as never)
  await ctx.plugin(TavernDomainEngine)
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`surface-${String(tempDirs.length)}`),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, adapter, agent }
}

/** Run one turn on the agent and resolve when it returns to idle. */
async function runTurn(ctx: Context, agent: Awaited<ReturnType<typeof boot>>['agent'], text: string): Promise<void> {
  const idle = new Promise<void>((resolve) => {
    const stop = ctx.on('agent/status', ({ agent: target, status }) => {
      if (target === agent && status === 'idle') { stop(); resolve() }
    })
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await idle
}

/** Names of the tools the adapter received for the first request. */
function offeredTools(adapter: RecordingAdapter): string[] {
  return (adapter.requests[0]?.tools ?? []).map(tool => tool.name).sort()
}

describe('roleplay request surface', () => {
  it('hides harness coding tools from a standard roleplay agent while keeping tavern tools', async () => {
    const rig = await boot({
      recordedPreset: ROLEPLAY_AGENT_PRESET_ID,
      globalTools: ['working_directory', 'analyzeImage', 'tavern_search_history', 'tavern_read_history_floor'],
    })
    await runTurn(rig.ctx, rig.agent, '你好')
    expect(offeredTools(rig.adapter)).toEqual(['tavern_read_history_floor', 'tavern_search_history'])
  })

  it('applies the same restriction when no preset registry is mounted', async () => {
    const rig = await boot({ globalTools: ['working_directory', 'analyzeImage', 'tavern_search_history'] })
    await runTurn(rig.ctx, rig.agent, '你好')
    expect(offeredTools(rig.adapter)).toEqual(['tavern_search_history'])
  })

  it('keeps harness tools for a coding preset other than standard', async () => {
    const rig = await boot({
      recordedPreset: 'cordis',
      globalTools: ['working_directory', 'analyzeImage', 'tavern_search_history'],
    })
    await runTurn(rig.ctx, rig.agent, 'inspect the repository')
    expect(offeredTools(rig.adapter)).toEqual(['analyzeImage', 'tavern_search_history', 'working_directory'])
  })

  it('keeps harness tools for the scenario creator preset', async () => {
    const rig = await boot({
      recordedPreset: SCENARIO_CREATOR_PRESET_ID,
      globalTools: ['working_directory', 'analyzeImage'],
    })
    await runTurn(rig.ctx, rig.agent, 'draft a card')
    expect(offeredTools(rig.adapter)).toEqual(['analyzeImage', 'working_directory'])
  })

  it('leaves the catalog alone when none of the hidden harness tools are mounted', async () => {
    const rig = await boot({ recordedPreset: ROLEPLAY_AGENT_PRESET_ID, globalTools: ['tavern_search_history'] })
    await runTurn(rig.ctx, rig.agent, '你好')
    expect(offeredTools(rig.adapter)).toEqual(['tavern_search_history'])
  })

  it('returns quietly from creation when the composition has no tools service', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-surface-notools-'))
    tempDirs.push(dir)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)
    const fakeAgent = { id: SessionId('surface-notools'), session: { snapshotEvents: () => [] } }
    await ctx.serial('agent/created', { agent: fakeAgent as never, source: 'startup' })
  })
})
