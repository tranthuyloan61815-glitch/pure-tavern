/**
 * Lifecycle wiring for group-speaker floor attribution and automatic cast seeding
 * when a scenario workspace attaches a new session.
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
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'

/** Adapter that records every outbound request and answers scripted text. */
class RecordingAdapter extends LlmAdapter {
  beforeReply?: () => Promise<void>
  readonly requests: GenerateOptions[] = []
  outputs: string[] = ['Okay.']

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) await this.beforeReply?.()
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
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function boot(): Promise<{
  readonly ctx: Context
  readonly adapter: RecordingAdapter
  readonly dir: string
}> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-speaker-'))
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
  await ctx.plugin(TavernDomainEngine, { chapterSummaryInterval: 0, firstChapterSummaryFloors: 0 })
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock', model: 'mock' }),
  } as never)
  return { ctx, adapter, dir }
}

describe('group floor speaker & workspace cast seeding', () => {
  it.each([false, true])('记录本轮发言人并只清除已用的指定发言人，生成途中改选：%s', async (changeSpeaker) => {
    const { ctx, adapter } = await boot()
    const alice = await ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Alice', description: '老板', personality: '温和', first_mes: 'Hi' })),
      'alice.json',
    )
    const clara = await ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Clara', description: '吟游诗人', personality: '机敏', first_mes: 'Hello' })),
      'clara.json',
    )
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('sess-floor-speaker'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const session = agent.session
    session.append('tavern/card-bound', {
      cardId: alice.cardId, cardName: alice.name, cardRevisionId: alice.cardRevisionId,
      greetings: [...alice.greetings], initialGreetingIndex: 0,
    })
    await ctx.tavernAssets.store.updateSessionConfig(session.id, {
      groupConfig: {
        enabled: true,
        memberCardIds: [alice.cardId, clara.cardId],
        strategy: 'round_robin',
        nextSpeakerCardId: clara.cardId,
        allowSelfResponse: false,
      },
    })
    if (changeSpeaker) {
      adapter.beforeReply = async () => {
        await ctx.tavernAssets.store.updateSessionConfig(session.id, { groupConfig: { nextSpeakerCardId: alice.cardId } })
      }
    }
    adapter.outputs = ['Clara 拨动琴弦。', '{"posture":{"summary":"Clara 坐在台前"}}']
    const idle = new Promise<void>((resolve) => {
      const stop = ctx.on('agent/status', ({ agent: target, status }) => {
        if (target === agent && status === 'idle') { stop(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Clara, sing.' }], source: { kind: 'user' } }))
    await idle
    await ctx.tavern.backgroundRunner.waitForSettlement(session.id)

    const speaker = session.snapshotEvents().find(e => e.type === 'tavern/floor-speaker')
    expect(speaker?.data.cardId).toBe(clara.cardId)
    expect(speaker?.data.cardName).toBe('Clara')
    expect(speaker?.data.targetSeq).toBeDefined()
    const config = await ctx.tavernAssets.store.getSessionConfig(session.id)
    expect(config?.groupConfig?.lastSpeakerCardId).toBe(clara.cardId)
    expect(config?.groupConfig?.nextSpeakerCardId).toBe(changeSpeaker ? alice.cardId : null)
  })

  it('seeds the default card into session cast on api-session/workspace-attached', async () => {
    const { ctx, dir } = await boot()
    const card = await ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', description: '酒馆老板', personality: '冷静', first_mes: '欢迎光临' })),
      'aria.json',
    )
    const workspaceId = 'ws-seed'
    const wsPath = join(dir, workspaceId)
    await mkdir(wsPath, { recursive: true })
    await ctx.tavernAssets.store.upsertScenario({
      workspaceId, title: '酒馆剧本', directory: wsPath,
      defaultCardId: card.cardId, defaultPresetId: null, worldInfoIds: [], regexIds: [],
    })
    const session = ctx.sessions.create(SessionId('sess-ws-seed'))
    const workspace: Workspace = {
      id: WorkspaceId(workspaceId),
      path: wsPath,
      title: '酒馆剧本',
      sessionIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      setTitle: async () => {},
      attachSession: async () => {},
      insertSessionBefore: async () => {},
      detachSession: async () => {},
      status: async () => 'ok',
    }
    await ctx.parallel('api-session/workspace-attached', { session, workspace })

    expect(session.snapshotEvents().some(e => e.type === 'tavern/card-bound')).toBe(true)
    const cast = await ctx.tavernAssets.store.listCast(session.id)
    expect(cast).toHaveLength(1)
    expect(cast[0]).toMatchObject({ name: 'Aria', presentInScene: true })
    expect(cast[0]?.id).toContain('aria')
  })
})
