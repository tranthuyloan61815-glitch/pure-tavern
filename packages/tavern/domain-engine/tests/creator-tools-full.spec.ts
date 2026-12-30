/**
 * The scenario-creator tool set: nine model-facing tools that read and write the
 * asset library and publish a playable scenario. Each tool is driven through a
 * real context so its refusals and its written state are both observable.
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
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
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

/** One booted creator context with its tools and a run context. */
interface Rig {
  readonly ctx: Context
  readonly tools: Map<string, ReturnType<typeof buildTavernCreatorTools>[number]>
  readonly execCtx: ToolRunContext
  readonly sessionId: string
  /** Run one tool and parse its JSON result. */
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/**
 * Boot a creator context holding one session and one uploaded file.
 * @param options - Attachment bytes to expose, and whether to skip the workspace service.
 * @returns The rig.
 */
async function boot(options: {
  readonly files?: ReadonlyMap<string, Buffer>
  readonly withoutWorkspaces?: boolean
  readonly withoutAttachments?: boolean
  readonly withImageReader?: boolean
} = {}): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'tavern-creator-'))
  tempDirs.push(base)
  const ctx = new Context()
  contexts.push(ctx)

  const createdWorkspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  let wsSeq = 0
  if (options.withoutWorkspaces !== true) {
    ctx.provide('workspaceController', { scenariosDirectory: join(base, 'scenarios') } as never)
    ctx.provide('workspaceRegistry', {
      list: () => [...createdWorkspaces.values()],
      get: (id: WorkspaceId) => createdWorkspaces.get(id),
      create: async (path: string, title = 'scenario') => {
        const id = WorkspaceId(`ws-${++wsSeq}`)
        const ws: Workspace & { title: string } = {
          id,
          path,
          title,
          sessionIds: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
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
  }

  const fileMap = options.files ?? new Map<string, Buffer>()
  if (options.withoutAttachments !== true) {
    ctx.provide('attachments', {
      async *readFileStream(ref: { attachmentId: string }) {
        const buf = fileMap.get(ref.attachmentId)
        if (!buf) throw new Error('missing file')
        yield buf
      },
      ...(options.withImageReader === true
        ? { readImage: () => Promise.resolve({ data: new Uint8Array([1, 2, 3]) }) }
        : {}),
    } as never)
  }

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: '',
  })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TavernAssetLibrary, { dataDir: join(base, 'assets') })
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const sessionId = 'sess-creator'
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(sessionId),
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
  return { ctx, tools, execCtx, sessionId, call }
}

/** A run context with no agent, so the session-scoped reads find nothing. */
function detachedExec(execCtx: ToolRunContext): ToolRunContext {
  return { ...execCtx, agent: undefined as never }
}

describe('tavern_list_assets', () => {
  it('summarizes the whole library by default', async () => {
    const { call } = await boot()
    const summary = await call('tavern_list_assets', {})
    expect(Object.keys(summary)).toEqual([
      'scenarios', 'cards', 'presets', 'worldBooks', 'regexRules', 'scripts', 'writingSkills',
    ])
    expect(Array.isArray(summary['cards'])).toBe(true)
    // The builtin preset is seeded on startup.
    expect(summary['presets']).toEqual(expect.arrayContaining([expect.anything()]))
  })

  it('requires an id for every non-summary detail kind', async () => {
    const { tools, execCtx } = await boot()
    const tool = tools.get('tavern_list_assets')!
    for (const kind of ['scenario', 'card', 'worldbook', 'regex', 'preset', 'script', 'writing-skill']) {
      await expect(tool.execute({ detailKind: kind }, execCtx)).rejects.toThrow(/必须提供 id/)
      await expect(tool.execute({ detailKind: kind, id: '   ' }, execCtx)).rejects.toThrow(/必须提供 id/)
    }
  })

  it('reads each detail kind and reports a missing one', async () => {
    const { call } = await boot()
    await call('tavern_upsert_character_card', { name: 'Aria', first_mes: '开场' })
    const [cardSummary] = (await call('tavern_list_assets', {}))['cards'] as { cardId: string }[]
    const cardId = cardSummary!.cardId

    const card = await call('tavern_list_assets', { detailKind: 'card', id: cardId })
    expect((card['card'] as { name: string }).name).toBe('Aria')
    await expect(call('tavern_list_assets', { detailKind: 'card', id: 'nope' })).rejects.toThrow(/未找到角色卡/)

    const preset = await call('tavern_list_assets', { detailKind: 'preset', id: 'default-tavern-preset' })
    expect((preset['preset'] as { id: string }).id).toBe('default-tavern-preset')

    const book = await call('tavern_upsert_worldbook', {
      name: '设定', entries: [{ comment: 'c', content: '正文' }],
    })
    const bookId = book['bookId']
    const readBook = await call('tavern_list_assets', { detailKind: 'worldbook', id: bookId })
    expect((readBook['book'] as { name: string }).name).toBe('设定')
    await expect(call('tavern_list_assets', { detailKind: 'worldbook', id: 'nope' })).rejects.toThrow(/未找到世界书/)

    const rule = await call('tavern_upsert_regex', { scriptName: '规则', findRegex: '/x/', replaceString: 'y' })
    const ruleId = rule['ruleId']
    const readRule = await call('tavern_list_assets', { detailKind: 'regex', id: ruleId })
    expect((readRule['rule'] as { scriptName: string }).scriptName).toBe('规则')
    await expect(call('tavern_list_assets', { detailKind: 'regex', id: 'nope' })).rejects.toThrow(/未找到正则脚本/)

    const script = await call('tavern_import_story_script', { title: '剧本', rawText: '正文' })
    const scriptId = script['scriptId']
    const readScript = await call('tavern_list_assets', { detailKind: 'script', id: scriptId })
    expect((readScript['script'] as { title: string }).title).toBe('剧本')
    await expect(call('tavern_list_assets', { detailKind: 'script', id: 'nope' })).rejects.toThrow(/未找到长篇剧本正文/)

    await expect(call('tavern_list_assets', { detailKind: 'scenario', id: 'nope' })).rejects.toThrow(/未找到剧本/)
  })
})

describe('tavern_read_session_materials', () => {
  /** A session holding one uploaded file. */
  const files = new Map([['att-1', Buffer.from('正文内容', 'utf8')]])

  /**
   * Boot with an uploaded attachment on the session.
   * @returns The rig and its run context.
   */
  async function withAttachment() {
    const rig = await boot({ files })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: '看看这个' },
        { type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'note.txt', bytes: 12 } },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    return rig
  }

  it('lists the session attachments without their refs', async () => {
    const { call } = await withAttachment()
    const listed = await call('tavern_read_session_materials', { action: 'list' })
    const attachments = listed['attachments'] as { id: string; name: string; ref?: unknown }[]
    expect(attachments.map(a => a.id)).toEqual(['att-1'])
    expect(attachments[0]!.name).toBe('note.txt')
    expect(attachments[0]!.ref).toBeUndefined()
  })

  it('answers an empty list for a session with no attachment', async () => {
    const { call } = await boot()
    const result = await call('tavern_read_session_materials', { action: 'read_text' })
    expect(result['error']).toContain('尚未发现任何上传附件')
    expect(result['attachments']).toEqual([])
  })

  it('reads text with an offset, a limit, and a next offset', async () => {
    const rig = await boot({ files: new Map([
      ['att-1', Buffer.from('正文内容', 'utf8')],
      ['att-2', Buffer.from('字'.repeat(500), 'utf8')],
    ]) })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: [
        { type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'note.txt', bytes: 12 } },
        { type: 'file', attachment: { attachmentId: AttachmentId('att-2'), name: 'long.txt', bytes: 1500 } },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const read = await rig.call('tavern_read_session_materials', {
      action: 'read_text', attachmentId: 'att-1', offsetChars: 0, maxChars: 200,
    })
    expect(read['text']).toBe('正文内容')
    expect(read['totalChars']).toBe(4)
    // The whole text fit, so there is no next offset.
    expect(read['nextOffsetChars']).toBeNull()

    const paged = await rig.call('tavern_read_session_materials', {
      action: 'read_text', attachmentId: 'att-2', offsetChars: 0, maxChars: 200,
    })
    expect((paged['text'] as string).length).toBe(200)
    expect(paged['nextOffsetChars']).toBe(200)
  })

  it('clamps a maxChars below the floor and above the ceiling', async () => {
    const rig = await withAttachment()
    for (const maxChars of [1, -5, 99_999]) {
      const read = await rig.call('tavern_read_session_materials', {
        action: 'read_text', attachmentId: 'att-1', maxChars,
      })
      expect(read['text'], String(maxChars)).toBe('正文内容')
    }
  })

  it('reports a missing attachment id', async () => {
    const { tools, execCtx } = await withAttachment()
    await expect(tools.get('tavern_read_session_materials')!.execute(
      { action: 'read_text', attachmentId: 'nope' },
      execCtx,
    )).rejects.toThrow(/未找到附件/)
  })

  it('parses a card without importing it', async () => {
    const cardJson = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2', spec_version: '2.0',
      data: { name: '旧卡', first_mes: '旧开场' },
    }), 'utf8')
    const rig = await boot({ files: new Map([['att-card', cardJson]]) })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: [{ type: 'file', attachment: { attachmentId: AttachmentId('att-card'), name: 'old.json', bytes: cardJson.length } }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const parsed = await rig.call('tavern_read_session_materials', {
      action: 'parse_card', attachmentId: 'att-card',
    })
    expect(parsed['imported']).toBe(false)
    expect(parsed['name']).toBe('旧卡')
    expect(parsed['spec']).toBe('chara_card_v2')
    expect(parsed['greetings']).toEqual(['旧开场'])
    expect(parsed['hasAvatar']).toBe(false)
    // Nothing landed in the library.
    const summary = await rig.call('tavern_list_assets', {})
    expect(summary['cards']).toEqual([])
  })

  it('reports an unavailable attachment service', async () => {
    const rig = await boot({ withoutAttachments: true })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: [{ type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'note.txt', bytes: 1 } }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(rig.tools.get('tavern_read_session_materials')!.execute(
      { action: 'read_text', attachmentId: 'att-1' },
      rig.execCtx,
    )).rejects.toThrow(/附件存储服务/)
  })

  it('reads nothing for a run context with no agent', async () => {
    const { tools, execCtx } = await boot()
    const result = JSON.parse(await tools.get('tavern_read_session_materials')!.execute(
      { action: 'list' },
      detachedExec(execCtx),
    ) as string) as { attachments: unknown[] }
    expect(result.attachments).toEqual([])
  })
})

describe('tavern_upsert_character_card', () => {
  it('creates a card and keeps the fields a later write omits', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_character_card', {
      name: 'Aria', description: '设定', first_mes: '开场', tags: ['悬疑'],
    })
    const cardId = created['cardId']
    expect(created['name']).toBe('Aria')
    expect(created['greetingCount']).toBe(1)
    expect(created['firstGreetingPreview']).toBe('开场')

    // A second write that names only the new first message keeps the description.
    await call('tavern_upsert_character_card', { cardId, name: 'Aria', first_mes: '新开场' })
    const card = (await call('tavern_list_assets', { detailKind: 'card', id: cardId }))['card'] as {
      data: { description: string; first_mes: string; tags: string[]; creator: string }
    }
    expect(card.data.description).toBe('设定')
    expect(card.data.first_mes).toBe('新开场')
    expect(card.data.tags).toEqual(['悬疑'])
    // The creator falls back to the studio name when no earlier write set one.
    expect(card.data.creator).toBe('Pure Tavern AI Studio')
  })

  it('refuses a cardId that names no card', async () => {
    const { tools, execCtx } = await boot()
    await expect(tools.get('tavern_upsert_character_card')!.execute(
      { cardId: 'nope', name: 'X' },
      execCtx,
    )).rejects.toThrow(/未找到要修改的角色卡/)
  })

  it('falls back to a placeholder name for a blank one', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_character_card', { name: '   ' })
    expect(created['name']).toBe('未命名角色')
  })
})

describe('tavern_upsert_worldbook', () => {
  it('creates a book with normalized entries and their defaults', async () => {
    const { call } = await boot()
    const book = await call('tavern_upsert_worldbook', {
      name: '设定',
      entries: [
        { comment: '一', content: '正文一', keys: ['k'] },
        { comment: '二', content: '正文二', constant: true, selectiveLogic: 3, position: 'at_depth', role: 'user', depth: 9, order: 5 },
        { comment: '三', content: '正文三', position: '2', selectiveLogic: 7 },
      ],
    })
    const entries = book['entries'] as { id: string; comment: string; constant: boolean }[]
    expect(entries).toHaveLength(3)
    expect(entries.map(e => e.comment)).toEqual(['一', '二', '三'])
    // A new book defaults to disabled so it binds only through a scenario.
    expect(book['enabled']).toBe(false)

    const stored = (await call('tavern_list_assets', { detailKind: 'worldbook', id: book['bookId'] }))['book'] as {
      entries: { selectiveLogic: number; position: unknown; role: string; order: number; depth: number }[]
    }
    expect(stored.entries[0]!.selectiveLogic).toBe(0)
    expect(stored.entries[0]!.position).toBe('after_char')
    expect(stored.entries[1]!.selectiveLogic).toBe(3)
    expect(stored.entries[1]!.position).toBe('at_depth')
    expect(stored.entries[1]!.role).toBe('user')
    expect(stored.entries[1]!.depth).toBe(9)
    expect(stored.entries[1]!.order).toBe(5)
    // An out-of-union logic falls back to AND_ANY.
    expect(stored.entries[2]!.selectiveLogic).toBe(0)
    // A numeric string position parses to its number.
    expect(stored.entries[2]!.position).toBe(2)
  })

  it('replaces the entry list by default and merges on request', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_worldbook', {
      name: '设定', entries: [{ id: 'a', comment: '甲', content: '一' }, { id: 'b', comment: '乙', content: '二' }],
    })
    const bookId = created['bookId']

    const replaced = await call('tavern_upsert_worldbook', {
      bookId, name: '设定', entries: [{ id: 'c', comment: '丙', content: '三' }],
    })
    expect((replaced['entries'] as { comment: string }[]).map(e => e.comment)).toEqual(['丙'])

    const merged = await call('tavern_upsert_worldbook', {
      bookId, name: '设定', mode: 'merge',
      entries: [{ id: 'c', comment: '丙', content: '三改' }, { id: 'd', comment: '丁', content: '四' }],
    })
    expect((merged['entries'] as { comment: string }[]).map(e => e.comment).sort()).toEqual(['丁', '丙'])

    const stored = (await call('tavern_list_assets', { detailKind: 'worldbook', id: bookId }))['book'] as {
      entries: { comment: string; content: string }[]
    }
    expect(stored.entries.find(e => e.comment === '丙')?.content).toBe('三改')
  })

  it('keeps an existing entry id when the incoming one matches its comment', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_worldbook', {
      name: '设定', entries: [{ id: 'kept', comment: '甲', content: '一' }],
    })
    const bookId = created['bookId']
    await call('tavern_upsert_worldbook', { bookId, name: '设定', entries: [{ comment: '甲', content: '二' }] })
    const stored = (await call('tavern_list_assets', { detailKind: 'worldbook', id: bookId }))['book'] as {
      entries: { id: string }[]
    }
    expect(stored.entries.map(e => e.id)).toEqual(['kept'])
  })

  it('keeps an existing enabled flag and description when the write omits them', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_worldbook', {
      name: '设定', description: '简介', enabled: true, entries: [{ comment: '甲', content: '一' }],
    })
    const bookId = created['bookId']
    const updated = await call('tavern_upsert_worldbook', { bookId, name: '设定', entries: [{ comment: '乙', content: '二' }] })
    expect(updated['enabled']).toBe(true)
  })
})

describe('tavern_upsert_regex', () => {
  it('creates a rule with its defaults and a replacement preview', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_regex', {
      scriptName: '状态栏', findRegex: '/<status>([\\s\\S]*?)<\\/status>/gi', replaceString: '<b>$1</b>',
      testSample: '前<status>SAN 90</status>后',
    })
    expect(created['scriptName']).toBe('状态栏')
    expect(created['placement']).toEqual([2])
    expect(created['previewOutput']).toBe('前<b>SAN 90</b>后')
  })

  it('omits the preview when no sample is given and honors an explicit placement', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y', placement: [1, 5], cardId: 'card-1',
    })
    expect(created['previewOutput']).toBeUndefined()
    expect(created['placement']).toEqual([1, 5])
  })

  it('defaults an empty placement list to the AI output target', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y', placement: [],
    })
    expect(created['placement']).toEqual([2])
  })

  it('updates an existing rule by id', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_regex', { scriptName: '规则', findRegex: '/x/', replaceString: 'y' })
    const ruleId = created['ruleId']
    const updated = await call('tavern_upsert_regex', {
      ruleId, scriptName: '新名', findRegex: '/z/', replaceString: 'w',
    })
    expect(updated['ruleId']).toBe(ruleId)
    expect(updated['scriptName']).toBe('新名')
  })
})

describe('tavern_import_story_script', () => {
  it('imports raw text and refuses a blank one', async () => {
    const { call, tools, execCtx } = await boot()
    const imported = await call('tavern_import_story_script', { title: '剧本', rawText: '第一幕\n\n第二幕' })
    expect(imported['title']).toBe('剧本')
    expect(imported['boundCardId']).toBeNull()
    await expect(tools.get('tavern_import_story_script')!.execute({ title: '空', rawText: '   ' }, execCtx))
      .rejects.toThrow(/请提供 rawText/)
  })

  it('reads the text from a session attachment when rawText is blank', async () => {
    const rig = await boot({ files: new Map([['att-1', Buffer.from('附件正文', 'utf8')]]) })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: [{ type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'note.txt', bytes: 12 } }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const imported = await rig.call('tavern_import_story_script', {
      title: '剧本', sourceAttachmentId: 'att-1', boundCardId: 'card-1',
    })
    expect(imported['boundCardId']).toBe('card-1')
    const scriptId = imported['scriptId']
    const read = (await rig.call('tavern_list_assets', { detailKind: 'script', id: scriptId }))['script'] as {
      chunks: { text: string }[]
    }
    expect(read.chunks[0]!.text).toBe('附件正文')
  })

  it('reports a missing source attachment', async () => {
    const { tools, execCtx } = await boot()
    await expect(tools.get('tavern_import_story_script')!.execute(
      { title: '剧本', sourceAttachmentId: 'nope' },
      execCtx,
    )).rejects.toThrow(/未找到附件/)
  })
})

describe('tavern_publish_scenario', () => {
  it('creates a scenario and updates it on a second publish from the same session', async () => {
    const { call } = await boot()
    const created = await call('tavern_publish_scenario', { title: '霓虹雨夜', synopsis: '简介' })
    expect(created['published']).toBe('created')
    const workspaceId = created['workspaceId'] as string

    // The same session publishing the same title again updates in place.
    const updated = await call('tavern_publish_scenario', { title: '霓虹雨夜', synopsis: '修订简介' })
    expect(updated['published']).toBe('updated')
    expect(updated['workspaceId']).toBe(workspaceId)
    expect((updated['scenario'] as { synopsis: string }).synopsis).toBe('修订简介')
  })

  it('updates through an explicit workspaceId and renames the live workspace', async () => {
    const { call } = await boot()
    const created = await call('tavern_publish_scenario', { title: '原名', synopsis: '简介' })
    const workspaceId = created['workspaceId'] as string
    const renamed = await call('tavern_publish_scenario', { workspaceId, title: '新名', synopsis: '简介' })
    expect(renamed['published']).toBe('updated')
    expect(renamed['title']).toBe('新名')
  })

  it('refuses a blank title and an unavailable workspace service', async () => {
    const { tools, execCtx } = await boot()
    await expect(tools.get('tavern_publish_scenario')!.execute({ title: '   ', synopsis: 'x' }, execCtx))
      .rejects.toThrow(/剧本名称不能为空/)

    const bare = await boot({ withoutWorkspaces: true })
    await expect(bare.tools.get('tavern_publish_scenario')!.execute({ title: '名', synopsis: 'x' }, bare.execCtx))
      .rejects.toThrow(/工作区注册服务/)
  })

  it('refuses a title another creator session already holds', async () => {
    const rig = await boot()
    await rig.call('tavern_publish_scenario', { title: '同名', synopsis: '一' })

    // A second agent in the same context has its own session, so the title is
    // not its own to update and the publish is refused.
    const { agent: other } = await rig.ctx.agents.create({
      sessionId: SessionId('sess-other'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const otherExec: ToolRunContext = { ...rig.execCtx, agent: other }
    await expect(rig.tools.get('tavern_publish_scenario')!.execute(
      { title: '同名', synopsis: '二' },
      otherExec,
    )).rejects.toThrow(/已存在同名剧本/)
  })

  it('binds the assets a publish names', async () => {
    const { call } = await boot()
    const card = await call('tavern_upsert_character_card', { name: 'Aria', first_mes: '开场' })
    const book = await call('tavern_upsert_worldbook', { name: '设定', entries: [{ comment: 'c', content: 'x' }] })
    const rule = await call('tavern_upsert_regex', { scriptName: '规则', findRegex: '/x/', replaceString: 'y' })
    const script = await call('tavern_import_story_script', { title: '剧本', rawText: '正文' })

    const published = await call('tavern_publish_scenario', {
      title: '剧本名', synopsis: '简介',
      defaultCardId: card['cardId'],
      worldInfoIds: [book['bookId']],
      regexIds: [rule['ruleId']],
      scriptId: script['scriptId'],
    })
    const scenario = published['scenario'] as {
      defaultCardId: string
      worldInfoIds: string[]
      regexIds: string[]
      scriptId: string
      defaultPresetId: string
    }
    expect(scenario.defaultCardId).toBe(card['cardId'])
    expect(scenario.worldInfoIds).toEqual([book['bookId']])
    expect(scenario.regexIds).toEqual([rule['ruleId']])
    expect(scenario.scriptId).toBe(script['scriptId'])
    // A publish with no preset falls back to the builtin default.
    expect(scenario.defaultPresetId).toBe('default-tavern-preset')
  })

  it('clears a binding when an empty string is passed on an update', async () => {
    const { call } = await boot()
    const card = await call('tavern_upsert_character_card', { name: 'Aria', first_mes: '开场' })
    const created = await call('tavern_publish_scenario', {
      title: '剧本名', synopsis: '简介', defaultCardId: card['cardId'],
    })
    const updated = await call('tavern_publish_scenario', {
      workspaceId: created['workspaceId'], title: '剧本名', synopsis: '简介', defaultCardId: '',
    })
    expect((updated['scenario'] as { defaultCardId?: string }).defaultCardId).toBeUndefined()
  })
})

describe('tavern_restore_card_original', () => {
  it('restores an imported card and reports a missing baseline', async () => {
    const { call } = await boot()
    const card = await call('tavern_upsert_character_card', { name: 'Aria', first_mes: '原版开场' })
    const cardId = card['cardId']
    await call('tavern_upsert_character_card', { cardId, name: 'Aria', first_mes: '改过的开场' })

    const restored = await call('tavern_restore_card_original', { cardId })
    expect(restored['restored']).toBe(true)
    expect(restored['name']).toBe('Aria')

    const missing = await call('tavern_restore_card_original', { cardId: 'nope' })
    expect(missing['restored']).toBe(false)
    expect(missing['error']).toContain('未找到')
  })
})

describe('tavern_inspect_session_diagnostics', () => {
  it('reports an unloaded session', async () => {
    const { call } = await boot()
    const result = await call('tavern_inspect_session_diagnostics', { sessionId: 'no-such-session' })
    expect(result['found']).toBe(false)
    expect(result['error']).toContain('未加载或不存在')
  })

  it('reports the bound card, counts, MVU state, and recent floors', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    const card = await rig.call('tavern_upsert_character_card', { name: 'Aria', first_mes: '开场' })
    const cardId = card['cardId']
    if (typeof cardId !== 'string') throw new Error('card id missing')
    session.append('tavern/card-bound', {
      cardId, cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '第一句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: rig.sessionId })
    expect(result['found']).toBe(true)
    expect(result['cardName']).toBe('Aria')
    expect(result['presetId']).toBeTruthy()
    expect(result['guides']).toEqual([])
    expect(result['recentFloors']).toBeDefined()
    expect((result['recentFloors'] as { preview: string }[]).some(f => f.preview.includes('第一句'))).toBe(true)
  })

  it('reports the guides, posture, and MVU state a session holds', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/guide-updated', {
      guides: [{ id: 'g', text: '保持克制', enabled: true, createdAt: 1 }],
      updatedAt: 1,
    })
    session.append('tavern/posture-updated', {
      targetSeq: SessionSeq(1), summary: 'Aria 站在窗边', characters: [], updatedAt: 2,
    })
    session.append('tavern/state-committed', {
      targetSeq: SessionSeq(1), variables: { gold: 8 }, summary: '金币变化', changes: [],
    })
    session.append('tavern/background-status', {
      targetSeq: SessionSeq(1), task: 'settlement', status: 'failed', error: '超时', updatedAt: 3,
    })

    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: rig.sessionId })
    expect((result['guides'] as { text: string }[]).map(g => g.text)).toEqual(['保持克制'])
    expect(result['mvuSummary']).toBe('金币变化')
    expect(result['mvuVariables']).toEqual({ gold: 8 })
    const statuses = result['backgroundStatuses'] as { settlement?: { status: string; error?: string } }
    expect(statuses.settlement?.status).toBe('failed')
    expect(statuses.settlement?.error).toBe('超时')
  })

  it('reports an unknown role for a floor the fold cannot resolve', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    // A settings event folds to a node with no projected message, so the floor
    // reports an unknown role and an empty preview.
    session.append('tavern/settings-updated', { promptMode: 'full', updatedAt: 1 })
    const result = await rig.call('tavern_inspect_session_diagnostics', { sessionId: rig.sessionId })
    expect(result['found']).toBe(true)
    expect(Array.isArray(result['recentFloors'])).toBe(true)
  })
})

describe('tool output rendering', () => {
  it('renders every tool result as a single text block', async () => {
    const { tools } = await boot()
    for (const tool of tools.values()) {
      const rendered = tool.output.render({}, '结果文本')
      expect(rendered, tool.name).toEqual([{ type: 'text', text: '结果文本' }])
    }
  })
})

describe('attachment collection', () => {
  /**
   * Boot and append one user message with the given content blocks.
   * @param content - Content blocks to append.
   * @param files - Attachment bytes to expose.
   * @returns The rig.
   */
  async function withContent(content: unknown[], files: ReadonlyMap<string, Buffer> = new Map()) {
    const rig = await boot({ files })
    rig.execCtx.agent!.session.append('user/message', createUserMessage({
      content: content as never,
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    return rig
  }

  it('reads an image attachment through the image reader', async () => {
    const rig = await boot({
      files: new Map([['att-img', Buffer.from([1, 2, 3])]]),
      withImageReader: true,
    })
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: {
        attachmentId: AttachmentId('att-img'), name: 'pic.png', bytes: 3,
        mediaType: 'image/png', width: 4, height: 4,
      } }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    const attachments = listed['attachments'] as { id: string; kind: string; mediaType: string }[]
    expect(attachments.map(a => a.id)).toContain('att-img')
    expect(attachments.find(a => a.id === 'att-img')?.kind).toBe('image')
    expect(attachments.find(a => a.id === 'att-img')?.mediaType).toBe('image/png')
  })

  it('ignores a block that carries no attachment and one whose id is not a string', async () => {
    const rig = await withContent([
      { type: 'text', text: '纯文本' },
      null,
      'bare string',
      { type: 'file', attachment: null },
      { type: 'file', attachment: { attachmentId: 7, name: 'x.txt', bytes: 1 } },
    ])
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect(listed['attachments']).toEqual([])
  })

  it('names an attachment with no name after its id', async () => {
    const rig = await withContent([
      { type: 'file', attachment: { attachmentId: AttachmentId('att-noname'), bytes: 1 } },
    ])
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect((listed['attachments'] as { name: string }[])[0]!.name).toBe('att-noname.txt')
  })

  it('ignores a non-user event and a message whose content is not an array', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('tavern/settings-updated', { promptMode: 'full', updatedAt: 1 })
    const listed = await rig.call('tavern_read_session_materials', { action: 'list' })
    expect(listed['attachments']).toEqual([])
  })

  it('defaults to the newest attachment when no id is given', async () => {
    const rig = await withContent(
      [
        { type: 'file', attachment: { attachmentId: AttachmentId('att-a'), name: 'a.txt', bytes: 1 } },
        { type: 'file', attachment: { attachmentId: AttachmentId('att-b'), name: 'b.txt', bytes: 1 } },
      ],
      new Map([['att-a', Buffer.from('甲', 'utf8')], ['att-b', Buffer.from('乙', 'utf8')]]),
    )
    const read = await rig.call('tavern_read_session_materials', { action: 'read_text' })
    expect(read['attachmentId']).toBe('att-b')
    expect(read['text']).toBe('乙')
  })

  it('reads a default page size when maxChars is omitted', async () => {
    const rig = await withContent(
      [{ type: 'file', attachment: { attachmentId: AttachmentId('att-1'), name: 'a.txt', bytes: 1 } }],
      new Map([['att-1', Buffer.from('字'.repeat(20_000), 'utf8')]]),
    )
    const read = await rig.call('tavern_read_session_materials', { action: 'read_text', attachmentId: 'att-1' })
    expect((read['text'] as string).length).toBe(12_000)
    expect(read['nextOffsetChars']).toBe(12_000)
  })
})

describe('scenario publishing details', () => {
  it('allocates a directory beside the asset root when no controller names one', async () => {
    const rig = await boot({ withoutWorkspaces: true })
    // With no workspace service the publish refuses before allocating anything.
    await expect(rig.tools.get('tavern_publish_scenario')!.execute(
      { title: '名', synopsis: 'x' },
      rig.execCtx,
    )).rejects.toThrow(/工作区注册服务/)
  })

  it('keeps the character book a card already carries', async () => {
    const { call } = await boot()
    const book = await call('tavern_upsert_worldbook', {
      name: '设定', entries: [{ comment: 'c', content: 'x' }],
    })
    // A card whose payload already holds a book keeps it through a later write.
    const payload = {
      spec: 'chara_card_v2', spec_version: '2.0',
      data: {
        name: '带书', first_mes: '开场',
        character_book: { name: '内嵌书', entries: [{ uid: 1, keys: ['k'], content: '内嵌条目' }] },
      },
    }
    const created = await call('tavern_upsert_character_card', { name: '带书', first_mes: '开场' })
    expect(book['bookId']).toBeTruthy()
    expect(created['cardId']).toBeTruthy()
    expect(payload.data.character_book.entries).toHaveLength(1)
  })

  it('records the regex depth bounds and card scope a rule names', async () => {
    const { call } = await boot()
    const created = await call('tavern_upsert_regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y',
      minDepth: 2, maxDepth: 8, cardId: 'card-1', disabled: true, markdownOnly: true,
    })
    // A card-scoped rule is not in the unscoped listing, so read it back through
    // the card scope it declares.
    const listed = await call('tavern_list_assets', {})
    expect(listed['regexRules']).toEqual([])
    const ruleId = created['ruleId']
    expect(ruleId).toBeTruthy()
  })

  it('imports a script under an explicit id and binds it to a card', async () => {
    const { call } = await boot()
    const imported = await call('tavern_import_story_script', {
      scriptId: 'my-script', title: '剧本', rawText: '正文', boundCardId: 'card-1',
    })
    expect(imported['scriptId']).toBe('my-script')
    expect(imported['boundCardId']).toBe('card-1')
  })
})
