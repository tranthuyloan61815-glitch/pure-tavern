/**
 * The creator tools' remaining branches: an attachment whose block is neither
 * file nor image, a repeated image id, an image with no name, the image reader,
 * a numeric entry position, the scenarios-root fallback, the summary projection
 * of every asset kind, and the publish paths that run without a creator session.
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
  readonly execCtx: ToolRunContext
  /** Run one tool and parse its JSON result. */
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Append one user message carrying the given content blocks. */
  readonly send: (content: unknown[]) => void
}

/**
 * Boot a rig.
 * @param options - Which optional services to provide.
 * @returns The rig.
 */
async function boot(options: {
  readonly withController?: boolean
  readonly imageBytes?: Uint8Array
} = {}): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'tavern-creator-branch-'))
  tempDirs.push(base)
  const ctx = new Context()
  contexts.push(ctx)

  const createdWorkspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  let wsSeq = 0
  ctx.provide('workspaceRegistry', {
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
  } as never)
  if (options.withController === true) {
    ctx.provide('workspaceController', { scenariosDirectory: join(base, 'scenarios') } as never)
  }

  ctx.provide('attachments', {
    async *readFileStream(ref: { attachmentId: string }) {
      yield Buffer.from(`file:${ref.attachmentId}`)
    },
    readImage: () => Promise.resolve({ data: options.imageBytes ?? new Uint8Array([1, 2, 3]) }),
  } as never)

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
    sessionId: SessionId('sess-creator-branch'),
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
  const send = (content: unknown[]): void => {
    agent.session.append('user/message', createUserMessage({
      content: content as never,
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  return { ctx, execCtx, call, send }
}

describe('attachment collection', () => {
  it('ignores a block whose type is neither file nor image', async () => {
    const rig = await boot()
    rig.send([
      { type: 'text', text: '正文', attachment: { attachmentId: 'att-text', bytes: 1 } },
      { type: 'file', attachment: { attachmentId: AttachmentId('att-file'), name: 'a.txt', bytes: 1 } },
    ])
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    const attachments = listed['attachments'] as { id: string }[]
    expect(attachments.map(a => a.id)).toEqual(['att-file'])
  })

  it('keeps one entry for an image id the session repeats', async () => {
    const rig = await boot()
    const image = {
      type: 'image',
      attachment: { attachmentId: AttachmentId('att-img'), name: 'a.png', bytes: 4, mediaType: 'image/png', width: 4, height: 4 },
    }
    rig.send([image])
    rig.send([image])
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect((listed['attachments'] as { id: string }[]).map(a => a.id)).toEqual(['att-img'])
  })

  it('names an image with no name after its id', async () => {
    const rig = await boot()
    rig.send([{
      type: 'image',
      attachment: { attachmentId: AttachmentId('att-noname'), bytes: 4, mediaType: 'image/png', width: 4, height: 4 },
    }])
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    const attachments = listed['attachments'] as { id: string; name: string; kind: string }[]
    expect(attachments[0]!.name).toBe('att-noname.png')
    expect(attachments[0]!.kind).toBe('image')
  })

  it('reads an image attachment through the image reader', async () => {
    const rig = await boot({ imageBytes: new Uint8Array([9, 8, 7]) })
    rig.send([{
      type: 'image',
      attachment: { attachmentId: AttachmentId('att-img'), name: 'a.png', bytes: 3, mediaType: 'image/png', width: 4, height: 4 },
    }])
    // Reading the image as text decodes the bytes the image reader returned.
    const read = await rig.call('tavern_read_session_materials', { action: 'read_text', attachmentId: 'att-img' })
    expect(read['name']).toBe('a.png')
    expect(read['totalChars']).toBe(3)
  })
})

describe('asset summary projection', () => {
  it('projects every asset kind with its optional bindings', async () => {
    const rig = await boot()
    const card = await rig.call('tavern_upsert_character_card', { name: 'Aria', first_mes: '开场' })
    const book = await rig.call('tavern_upsert_worldbook', {
      name: '设定', entries: [{ comment: 'c', content: 'x' }],
    })
    const rule = await rig.call('tavern_upsert_regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y',
    })
    const script = await rig.call('tavern_import_story_script', {
      title: '剧本', rawText: '正文', boundCardId: card['cardId'],
    })

    // One scenario carrying every binding, and one carrying none.
    await rig.call('tavern_publish_scenario', {
      title: '全绑定', synopsis: '简介',
      defaultCardId: card['cardId'],
      worldInfoIds: [book['bookId']],
      regexIds: [rule['ruleId']],
      scriptId: script['scriptId'],
    })
    await rig.call('tavern_publish_scenario', { title: '无绑定', synopsis: '简介' })

    const summary = await rig.call('tavern_list_assets', {})
    const scenarios = summary['scenarios'] as {
      title: string
      defaultCardId: string | null
      defaultPresetId: string | null
      scriptId: string | null
    }[]
    const bound = scenarios.find(s => s.title === '全绑定')
    const unbound = scenarios.find(s => s.title === '无绑定')
    expect(bound?.defaultCardId).toBe(card['cardId'])
    expect(bound?.scriptId).toBe(script['scriptId'])
    expect(unbound?.defaultCardId).toBeNull()
    expect(unbound?.scriptId).toBeNull()

    const worldBooks = summary['worldBooks'] as { entryCount: number }[]
    expect(worldBooks.some(b => b.entryCount === 1)).toBe(true)
    const regexRules = summary['regexRules'] as { scriptName: string }[]
    expect(regexRules.some(r => r.scriptName === '规则')).toBe(true)
    const scripts = summary['scripts'] as { totalChunks: number; boundCardId: string | null }[]
    expect(scripts[0]!.totalChunks).toBeGreaterThan(0)
    expect(scripts[0]!.boundCardId).toBe(card['cardId'])
  })

  it('reads one stored scenario by workspace id', async () => {
    const rig = await boot()
    const published = await rig.call('tavern_publish_scenario', { title: '剧本', synopsis: '简介' })
    const workspaceId = published['workspaceId']
    const read = await rig.call('tavern_list_assets', { detailKind: 'scenario', id: workspaceId })
    expect((read['scenario'] as { title: string }).title).toBe('剧本')
  })
})

describe('card upsert', () => {
  it('keeps the character book a card already carries', async () => {
    const rig = await boot()
    const payload = {
      spec: 'chara_card_v2', spec_version: '2.0',
      data: {
        name: '带书', first_mes: '开场',
        character_book: { name: '内嵌书', entries: [{ uid: 1, keys: ['k'], content: '内嵌条目' }] },
      },
    }
    const created = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect(created['attachments']).toEqual([])

    // Import the card directly so it carries a book, then iterate it.
    const store = rig.ctx.tavernAssets.store
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify(payload)), 'book.json')
    const updated = await rig.call('tavern_upsert_character_card', {
      cardId: card.cardId, name: '带书', first_mes: '新开场',
    })
    expect(updated['cardId']).toBe(card.cardId)

    const read = await rig.call('tavern_list_assets', { detailKind: 'card', id: card.cardId })
    const data = (read['card'] as { data: { character_book?: unknown; first_mes: string } }).data
    expect(data.character_book).toBeDefined()
    expect(data.first_mes).toBe('新开场')
  })
})

describe('publishing without a creator session', () => {
  it('creates a scenario with no creator session id', async () => {
    const rig = await boot()
    const detached: ToolRunContext = { ...rig.execCtx, agent: undefined as never }
    const tools = new Map(buildTavernCreatorTools(rig.ctx).map(t => [t.name, t]))
    const result = JSON.parse(await tools.get('tavern_publish_scenario')!.execute(
      { title: '无会话', synopsis: '简介' },
      detached,
    ) as string) as { published: string; scenario: { creatorSessionId?: string } }
    expect(result.published).toBe('created')
    expect(result.scenario.creatorSessionId).toBeUndefined()
  })

  it('falls back to the stored directory when the live workspace is gone', async () => {
    const rig = await boot()
    const created = await rig.call('tavern_publish_scenario', { title: '剧本', synopsis: '原' })
    const workspaceId = created['workspaceId']

    // Drop the workspace from the registry, so the update has no live path.
    const registry = rig.ctx.get('workspaceRegistry') as { list: () => Workspace[] }
    const original = registry.list
    registry.list = () => []
    const updated = await rig.call('tavern_publish_scenario', {
      workspaceId, title: '剧本', synopsis: '改', defaultPresetId: '',
    })
    registry.list = original

    const scenario = updated['scenario'] as { synopsis: string; defaultPresetId?: string; directory: string }
    expect(scenario.synopsis).toBe('改')
    expect(scenario.defaultPresetId).toBeUndefined()
    expect(scenario.directory).toBeTruthy()
  })

  it('allocates under the asset root when no controller names a scenarios directory', async () => {
    const rig = await boot({ withController: false })
    const published = await rig.call('tavern_publish_scenario', { title: '回退根', synopsis: '简介' })
    const directory = (published['scenario'] as { directory: string }).directory
    // The fallback root sits beside the asset directory, not under a controller.
    expect(directory).toContain('scenarios')
  })
})

describe('session diagnostics', () => {
  it('previews a floor whose blocks mix text and images', async () => {
    const rig = await boot()
    rig.send([
      { type: 'text', text: '图前正文' },
      { type: 'image', attachment: { attachmentId: AttachmentId('att-1'), name: 'a.png', bytes: 4, mediaType: 'image/png', width: 4, height: 4 } },
    ])
    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: 'sess-creator-branch' })
    expect(result['found']).toBe(true)
    const floors = result['recentFloors'] as { preview: string; role: string }[]
    expect(floors.some(f => f.preview.includes('图前正文'))).toBe(true)
  })
})
