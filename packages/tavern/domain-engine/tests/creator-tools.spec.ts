import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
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
import TavernDomainEngine from '../src/index.ts'
import { SCENARIO_CREATOR_PRESET_ID } from '../src/preset-ids.ts'
import applyCreatorTools, { buildTavernCreatorTools } from '../src/creator-tools.ts'

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = '你可以用 <UpdateVariable>_.add("$.hp", 5)</UpdateVariable> 示范规则。'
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

describe('Tavern scenario-creator mode & creator tools', () => {
  it('isolates scenario-creator sessions from RP card prompt assembly and MVU settlement', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-tavern-creator-mode-'))
    tempDirs.push(base)
    const adapter = new RecordingAdapter()

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
      personaPrefix: '我是创作向系统提示词',
    })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TavernAssetLibrary, { dataDir: join(base, 'assets') })
    await ctx.plugin(TavernDomainEngine)
    ctx.llm.registerAdapter(['mock'], adapter)

    const wsId = WorkspaceId('ws-rp')
    const wsPath = join(base, 'scenarios', 'rp-one')
    const card = await ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: { name: '林绵绵', description: 'RP卡内容', first_mes: '你好呀！' },
      })),
      'lin.json',
    )
    await ctx.tavernAssets.store.upsertScenario({
      workspaceId: wsId,
      title: '测试剧本',
      synopsis: 'RP背景简介',
      directory: wsPath,
      defaultCardId: card.cardId,
      defaultPresetId: 'default-tavern-preset',
      worldInfoIds: [],
      regexIds: [],
    })

    const workspaceObj = {
      id: wsId,
      path: wsPath,
      title: '测试剧本',
      sessionIds: [] as SessionId[],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      setTitle: async () => {},
      attachSession: async () => {},
      insertSessionBefore: async () => {},
      detachSession: async () => {},
      status: async () => 'ok' as const,
    }
    ctx.provide('workspaceRegistry', {
      list: () => [workspaceObj],
      get: (id: WorkspaceId) => (id === wsId ? workspaceObj : undefined),
      create: async () => workspaceObj,
      delete: async () => false,
    } as never)

    const { agent } = await ctx.agents.create({
      sessionId: SessionId('sess-creator-iso'),
      agentOptions: { provider: 'mock', model: 'mock-creator' },
    })
    agent.session.append('agent-preset/selected', { agentPreset: SCENARIO_CREATOR_PRESET_ID })
    ctx.emit('api-session/workspace-attached', {
      session: agent.session,
      workspace: workspaceObj,
    })

    // 制作模式不应自动绑定 RP 角色卡与发送 RP 开场白
    const preEvents = agent.session.snapshotEvents()
    expect(preEvents.some(e => e.type === 'tavern/card-bound')).toBe(false)
    expect(preEvents.some(e => e.type === 'tavern/greeting')).toBe(false)

    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '帮我讲解 <UpdateVariable>' }], source: { kind: 'user' } }))
    await idle

    // 应保留创作 SystemPrompt 而未被 RP 覆盖，且不把示例标签误结算为 MVU 状态提交
    expect(errors).toEqual([])
    expect(adapter.requests).toHaveLength(1)
    const outboundSystem = adapter.requests[0]!.messages
      .filter(m => m.role === 'system')
      .map(m => m.content.map(c => (c.type === 'text' ? c.text : '')).join(''))
      .join('\n')
    expect(outboundSystem).toContain('我是创作向系统提示词')
    const postEvents = agent.session.snapshotEvents()
    expect(postEvents.some(e => e.type === 'tavern/state-committed')).toBe(false)

    await ctx.fiber.dispose()
  })

  it('reads uploaded session materials and authors card, worldbook, regex, script, and published scenario', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-tavern-creator-tools-'))
    tempDirs.push(base)
    const scenariosRoot = join(base, 'scenarios')
    const novelBytes = Buffer.from('第一章 霓虹雨夜\n林岚推开了霓虹酒吧的玻璃门……', 'utf8')
    const oldCardJson = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: { name: '旧卡主角', description: '旧设定', first_mes: '旧开场白' },
    }), 'utf8')

    const ctx = new Context()
    const createdWorkspaces = new Map<WorkspaceId, Workspace & { title: string }>()
    let wsSeq = 0
    ctx.provide('workspaceController', { scenariosDirectory: scenariosRoot } as never)
    ctx.provide('workspaceRegistry', {
      list: () => [...createdWorkspaces.values()],
      get: (id: WorkspaceId) => createdWorkspaces.get(id),
      create: async (path: string, title = 'scenario') => {
        const id = WorkspaceId(`ws-pub-${++wsSeq}`)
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

    const fileMap = new Map<string, Buffer>([
      ['att-novel', novelBytes],
      ['att-oldcard', oldCardJson],
    ])
    ctx.provide('attachments', {
      async *readFileStream(ref: { attachmentId: string }) {
        const buf = fileMap.get(ref.attachmentId)
        if (!buf) throw new Error('missing file')
        yield buf
      },
    } as never)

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
    await ctx.plugin(applyCreatorTools)

    const { agent: creatorAgent } = await ctx.agents.create({
      sessionId: SessionId('sess-creator-1'),
      agentOptions: { provider: 'mock', model: 'mock-creator' },
    })
    creatorAgent.session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: '帮我基于这本小说和旧卡做剧本' },
        { type: 'file', attachment: { attachmentId: AttachmentId('att-novel'), name: 'neon-story.txt', bytes: novelBytes.length } },
        { type: 'file', attachment: { attachmentId: AttachmentId('att-oldcard'), name: 'old.json', bytes: oldCardJson.length } },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const tools = new Map(buildTavernCreatorTools(ctx).map(t => [t.name, t]))
    const execCtx: ToolRunContext = {
      callId: ToolCallId('c1'),
      rootCallId: ToolCallId('c1'),
      name: '',
      arguments: {},
      token: Symbol('dsh.tool.execution') as ToolExecutionToken,
      signal: new AbortController().signal,
      agent: creatorAgent,
      deferContext: () => {},
      concludeTurn: () => {},
    }

    // 1. 读取会话上传材料与解析旧角色卡
    const listedFiles = JSON.parse(await tools.get('tavern_read_session_materials')!.execute(
      { action: 'list' },
      execCtx,
    ) as string) as { attachments: Array<{ id: string }> }
    expect(listedFiles.attachments.map(a => a.id)).toEqual(['att-novel', 'att-oldcard'])

    const readNovel = JSON.parse(await tools.get('tavern_read_session_materials')!.execute(
      { action: 'read_text', attachmentId: 'att-novel', maxChars: 500 },
      execCtx,
    ) as string) as { text: string; nextOffsetChars: number | null }
    expect(readNovel.text).toContain('林岚推开了霓虹酒吧')
    expect(readNovel.nextOffsetChars).toBeNull()

    const parsedOld = JSON.parse(await tools.get('tavern_read_session_materials')!.execute(
      { action: 'parse_card', attachmentId: 'att-oldcard', importToLibrary: true },
      execCtx,
    ) as string) as { imported: boolean; card: { cardId: string; name: string } }
    expect(parsedOld.imported).toBe(true)
    expect(parsedOld.card.name).toBe('旧卡主角')

    // 2. 基于旧卡迭代升级生成完整人设卡 + 世界书 + 正则预览 + 无损切块剧本
    const cardRes = JSON.parse(await tools.get('tavern_upsert_character_card')!.execute({
      cardId: parsedOld.card.cardId,
      name: '林岚',
      description: '霓虹港私家侦探',
      first_mes: '<status>SAN 90</status>\n\n雨滴敲打着霓虹灯管。',
      alternate_greetings: ['夜幕降临，酒吧门铃轻响。'],
    }, execCtx) as string) as { cardId: string; name: string; greetingCount: number }
    expect(cardRes.cardId).toBe(parsedOld.card.cardId)
    expect(cardRes.name).toBe('林岚')
    expect(cardRes.greetingCount).toBe(2)

    // 原地迭代时省略 name 应直接沿用既有角色名，不强制报错重传
    const cardIterRes = JSON.parse(await tools.get('tavern_upsert_character_card')!.execute({
      cardId: cardRes.cardId,
      alternate_greetings: ['夜幕降临，酒吧门铃轻响。', '雨夜停电，烛火微明。'],
    }, execCtx) as string) as { cardId: string; name: string; greetingCount: number }
    expect(cardIterRes.name).toBe('林岚')
    expect(cardIterRes.greetingCount).toBe(3)

    const wbRes = JSON.parse(await tools.get('tavern_upsert_worldbook')!.execute({
      name: '霓虹雨夜设定集',
      enabled: false,
      entries: [
        { comment: 'MVU初始变量', keys: [], constant: true, content: '[initvar]\n{"san": 90}' },
        { comment: '酒吧区域', keys: ['酒吧', '酒保'], constant: false, content: '地下情报交易中心。' },
      ],
    }, execCtx) as string) as { bookId: string; entryCount: number }
    expect(wbRes.entryCount).toBe(2)

    const rxRes = JSON.parse(await tools.get('tavern_upsert_regex')!.execute({
      scriptName: '状态标签卡片化',
      findRegex: '/<status>([\\s\\S]*?)<\\/status>/gi',
      replaceString: '<div class="content-box">$1</div>',
      testSample: '<status>SAN 90</status>',
    }, execCtx) as string) as { ruleId: string; previewOutput?: string }
    expect(rxRes.previewOutput).toBe('<div class="content-box">SAN 90</div>')

    const scriptRes = JSON.parse(await tools.get('tavern_import_story_script')!.execute({
      title: '霓虹雨夜大纲',
      sourceAttachmentId: 'att-novel',
      boundCardId: cardRes.cardId,
    }, execCtx) as string) as { scriptId: string; totalChunks: number }
    expect(scriptRes.totalChunks).toBeGreaterThan(0)

    // 3. 发布为独立剧本并验证同创作会话幂等更新
    const pub1 = JSON.parse(await tools.get('tavern_publish_scenario')!.execute({
      title: '霓虹雨夜',
      synopsis: '雨夜都市悬疑侦探剧本。',
      defaultCardId: cardRes.cardId,
      worldInfoIds: [wbRes.bookId],
      regexIds: [rxRes.ruleId],
      scriptId: scriptRes.scriptId,
    }, execCtx) as string) as { published: string; workspaceId: string; scenario: { creatorSessionId?: string } }
    expect(pub1.published).toBe('created')
    expect(pub1.scenario.creatorSessionId).toBe('sess-creator-1')

    const pub2 = JSON.parse(await tools.get('tavern_publish_scenario')!.execute({
      title: '霓虹雨夜',
      synopsis: '修订后侦探舞台简介。',
      defaultCardId: cardRes.cardId,
      worldInfoIds: [wbRes.bookId],
      regexIds: [rxRes.ruleId],
    }, execCtx) as string) as { published: string; workspaceId: string; scenario: { synopsis: string } }
    expect(pub2.published).toBe('updated')
    expect(pub2.workspaceId).toBe(pub1.workspaceId)
    expect(pub2.scenario.synopsis).toBe('修订后侦探舞台简介。')
    expect(createdWorkspaces.size).toBe(1)

    await ctx.fiber.dispose()
  })
})
