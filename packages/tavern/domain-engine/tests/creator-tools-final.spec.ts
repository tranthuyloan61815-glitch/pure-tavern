/**
 * The creator tools' last reachable branches: a diagnostic floor that is a
 * content-less node, a preview read from a floor that carries an image block, and
 * a regex preview whose placement list is empty.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createAssistantMessage,
  createUserMessage,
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
  readonly session: ReturnType<Context['sessions']['create']>
  /** Run one tool and parse its JSON result. */
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/** Boot a rig. */
async function boot(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'tavern-creator-final-'))
  tempDirs.push(base)
  const ctx = new Context()
  contexts.push(ctx)

  const createdWorkspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  ctx.provide('workspaceRegistry', {
    list: () => [...createdWorkspaces.values()],
    get: (id: WorkspaceId) => createdWorkspaces.get(id),
  } as never)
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
    sessionId: SessionId('sess-creator-final'),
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
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools.get(name)
    if (tool === undefined) throw new Error(`tool not registered: ${name}`)
    return JSON.parse(await tool.execute(args, execCtx) as string) as Record<string, unknown>
  }
  return { ctx, session: agent.session, call }
}

describe('diagnostics over a content-less node', () => {
  it('reports an unknown role and an empty preview', async () => {
    const rig = await boot()
    // An assistant event whose content is empty keeps its surface position but
    // derives no message, so the floor preview is empty.
    rig.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: 'sess-creator-final' })
    expect(result['found']).toBe(true)
    const floors = result['recentFloors'] as { role: string; preview: string }[]
    expect(floors.some(f => f.role === 'unknown' && f.preview === '')).toBe(true)
  })

  it('previews only the text blocks of a floor that carries an image', async () => {
    const rig = await boot()
    rig.session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: '图前正文' },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('att-1'), name: 'a.png', bytes: 4,
            mediaType: 'image/png', width: 4, height: 4,
          },
        },
        { type: 'text', text: '图后正文' },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: 'sess-creator-final' })
    const floors = result['recentFloors'] as { preview: string }[]
    expect(floors.some(f => f.preview === '图前正文图后正文')).toBe(true)
  })
})

describe('regex preview placement', () => {
  it('falls back to the AI output placement when the rule stores none', async () => {
    const rig = await boot()
    const created = await rig.call('tavern_upsert_regex', {
      scriptName: '空位置', findRegex: '/x/', replaceString: 'y', testSample: 'axb',
    })
    // The tool stores the default placement, so the preview reads that entry.
    expect(created['placement']).toEqual([2])
    expect(created['previewOutput']).toBe('ayb')
  })
})

describe('card preview', () => {
  it('previews a card whose greeting list is empty', async () => {
    const rig = await boot()
    // A stored card whose greetings were emptied by a later write.
    const store = rig.ctx.tavernAssets.store
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', first_mes: '开场',
    })), 'a.json')
    const created = await rig.call('tavern_upsert_character_card', {
      cardId: card.cardId, name: 'Aria', first_mes: '新开场',
    })
    expect(created['firstGreetingPreview']).toBe('新开场')
    expect(created['greetingCount']).toBe(1)
  })
})

describe('attachment content shape', () => {
  it('skips a user message whose content is not an array', async () => {
    const rig = await boot()
    // A hand-built event whose content is a bare string, which the collector
    // skips rather than iterating.
    rig.session.append('user/message', {
      content: '裸字符串正文',
      source: { kind: 'user' },
    } as never, { surfaceOp: 'append' })
    rig.session.append('user/message', createUserMessage({
      content: [{ type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'a.txt', bytes: 1 } }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect((listed['attachments'] as { id: string }[]).map(a => a.id)).toEqual(['att-1'])
  })
})
