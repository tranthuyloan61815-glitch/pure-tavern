/** 通过真实回合回放分支、回溯和编辑，只在模型适配器处记录最终请求。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  freezeMessage,
  type GenerateOptions,
  type RequestMessage,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { collectVisibleStoryFloors } from '../src/background-helpers.ts'
import { ConfigSchema } from '../src/config.ts'
import TavernDomainEngine from '../src/index.ts'
import { handleSessionRoutes } from '../src/routes/sessions.ts'
import { pathSegments } from '../src/routes/shared.ts'
import { extractMessageText } from '../src/session-state.ts'

const agentOptions = { provider: 'mock', model: 'story' }
const backgroundModel = { provider: 'mock', model: 'background' }

function settlement(summary: string, text: string) {
  return { posture: { summary }, candidates: [{ kind: 'action', text }] }
}

class ReplayAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  story = ''
  background = ''

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = options.model === agentOptions.model ? this.story : this.background
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function textOf(messages: readonly RequestMessage[]) {
  return messages.map(extractMessageText).join('\n')
}

async function boot(persist = false) {
  const root = await mkdtemp(join(tmpdir(), 'tavern-request-replay-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      const runner = ctx.get('tavern')?.backgroundRunner
      if (runner) await Promise.all(ctx.sessions.list().map(session => runner.waitForSettlement(session.id)))
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  if (persist) await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TavernAssetLibrary, { dataDir: join(root, 'assets') })
  // 由用例指定摘要时机，使旧摘要在等长改写后的首次请求中仍留在资产库。
  const config = ConfigSchema({ autoCastSettlement: false, firstChapterSummaryFloors: 0, chapterSummaryInterval: 0 })
  await ctx.plugin(TavernDomainEngine, config)
  const adapter = new ReplayAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const { store } = ctx.tavernAssets
  const { backgroundRunner } = ctx.tavern
  const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
    name: '守塔人', description: '掌管北岸灯塔。', first_mes: '欢迎。', post_history_instructions: '描写海面。',
  })))

  async function create(id: string) {
    const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions })
    const { session } = handle.agent
    session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
      greetings: [...card.greetings], initialGreetingIndex: 0,
    })
    session.append('tavern/settings-updated', { backgroundModel, updatedAt: 1 })
    return handle
  }

  async function turn(agent: Agent, input: string | UserMessage, reply: string, result = settlement('留在岸边', '查看潮汐表')) {
    const start = adapter.requests.length
    adapter.story = reply
    adapter.background = JSON.stringify(result)
    agent.followup(typeof input === 'string'
      ? createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] })
      : input)
    await agent.whenIdle()
    await backgroundRunner.waitForSettlement(agent.session.id)
    const requests = adapter.requests.slice(start).filter(request => request.model === agentOptions.model)
    expect(requests).toHaveLength(1)
    const { messages, system } = requests[0]!
    expect(system).toBeUndefined()
    expect(messages[0]?.role).toBe('system')
    expect(messages.slice(1).some(message => message.role === 'system')).toBe(false)
    return messages
  }

  // 仅在临时端口挂载所测的会话子路由，直接读取候选栏实际消费的 JSON。
  async function candidates(agent: Agent, guidance?: string): Promise<unknown> {
    if (!ctx.get('webServer')) await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const path = `/api/tavern/sessions/${encodeURIComponent(agent.session.id)}/${guidance === undefined ? 'background' : 'candidates'}`
    const url = new URL(path, ctx.webServer.getOrigin())
    const unregister = ctx.webServer.register({
      kind: 'exact', path,
      handler: async (req, res) => {
        const handled = await handleSessionRoutes({
          ctx, assetStore: store, backgroundRunner, config, req, res,
          method: req.method!, url, segs: pathSegments(url.pathname),
        })
        if (!handled) res.writeHead(404).end()
      },
    })
    try {
      const response = await fetch(url, guidance === undefined ? undefined : { method: 'POST', body: JSON.stringify({ guidance }) })
      expect(response.status).toBe(200)
      return await response.json()
    } finally {
      unregister()
    }
  }

  return { ctx, create, turn, candidates, adapter, store, card, backgroundRunner }
}

describe('真实酒馆回合的出站请求', () => {
  it('分支 0 → 1 → 0：未结算分支不继承姿势、变量或候选，切回后恢复原分支', async () => {
    const { create, turn, candidates } = await boot()
    const { agent } = await create('swipe')
    const { session } = agent
    const original = '守塔人走上钟楼。'
    const alternate = '守塔人潜入水下。'
    const first = settlement('双手紧握铜钟的绳索', '询问敲钟的时辰')
    const second = settlement('背靠水底的石壁', '寻找水下出口')
    await turn(agent, '你要去哪里？', original + '<UpdateVariable>_.set("bellCode", 7319)</UpdateVariable>', first)
    const floor = session.snapshotEvents().find(event => event.type === 'assistant/message')!
    const targetSeq = floor.seq
    expect(session.snapshotEvents().find(event => event.type === 'tavern/state-committed')?.data)
      .toMatchObject({ targetSeq, swipeIndex: 0, variables: { bellCode: 7319 } })
    const initial = await candidates(agent)
    expect(initial).toMatchObject({ ...first, candidatesTargetSeq: targetSeq })

    session.append('tavern/swipe-added', {
      targetSeq, swipeIndex: 1, activate: true, turn: floor.data.turn, step: floor.data.step,
      message: createAssistantMessage({ content: [{ type: 'text', text: alternate }], source: agentOptions }),
    })
    const unsettled = await candidates(agent)
    expect(unsettled).toMatchObject({ posture: null, candidates: [] })
    expect(unsettled).not.toHaveProperty('candidatesTargetSeq')

    // 原地续写会保留最后一个助手楼层，随后还能在同一局切回第零个分支。
    const branch = await turn(agent, createUserMessage({
      content: [], source: { kind: 'tavern-trigger', mode: 'continue', targetSeq, swipeIndex: 1 },
    }), '水里飘来一片叶子。', second)
    expect(branch.filter(m => m.role === 'assistant').map(extractMessageText)).toContain(alternate)
    for (const stale of [original, first.posture.summary, 'bellCode', '7319']) expect(textOf(branch)).not.toContain(stale)
    expect(await candidates(agent)).toMatchObject({ ...second, candidatesTargetSeq: targetSeq })

    session.append('tavern/swipe-selected', { targetSeq, swipeIndex: 0, message: floor.data.message })
    expect(await candidates(agent)).toMatchObject({ ...first, candidatesTargetSeq: targetSeq })
    const restored = await turn(agent, '接下来呢？', '钟声响了。')
    expect(restored.filter(m => m.role === 'assistant').map(extractMessageText)).toContain(original)
    const text = textOf(restored)
    expect(text.split(first.posture.summary)).toHaveLength(2)
    expect(text).toContain('"bellCode":7319')
    expect(text).not.toContain('<UpdateVariable>')
    expect(text).not.toContain(alternate)
    expect(text).not.toContain(second.posture.summary)
  })

  it('截断并等长重写：同序号的历史不会复用旧章摘要或 BM25 召回缓存', async () => {
    const { ctx, create, turn, adapter, backgroundRunner, store } = await boot(true)
    const initial = await create('timeline')
    const { id, seq: retained } = initial.agent.session
    await initial.dispose()

    // 两条时间线都从同一个持久化断点恢复，确保重开标记也占用相同序号。
    async function writeTimeline(marker: string) {
      const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions })
      const { agent } = handle
      // 只在第九楼提问时启用召回，避免重写途中用其他序号预先覆盖旧缓存。
      await store.updateSessionConfig(id, { autoRecallRelevantFloors: false })
      await turn(agent, '打开航海日志。', `琥珀航标：${marker}`)
      await turn(agent, '收起纸笔。', '云遮住太阳。')
      await turn(agent, '登上甲板。', '水手放下风帆。')
      await turn(agent, '走到船头。', '远处飘来薄雾。')
      await store.updateSessionConfig(id, { autoRecallRelevantFloors: true, autoRecallTopK: 1 })
      const floors = collectVisibleStoryFloors(agent.session)
      expect(floors).toHaveLength(8)
      return { handle, agent, seqs: floors.map(floor => floor.seq), logLength: agent.session.seq }
    }

    const old = await writeTimeline('OLD_TIMELINE_MARKER')
    adapter.background = JSON.stringify({ title: '旧航线', content: 'OLD_CHAPTER_MARKER' })
    const summary = await backgroundRunner.summarizeChapterNow(old.agent.session)
    expect(summary.memory).toMatchObject({
      floorStart: 1, floorEnd: 8, sourceLastSeq: old.seqs[7], content: 'OLD_CHAPTER_MARKER',
    })
    const question = '琥珀航标指向哪里？'
    const before = textOf(await turn(old.agent, question, '驶向南方。'))
    const recall = '[Auto-Recalled Earlier Story Context (BM25)]\n- [Floor #2 (assistant)]: 琥珀航标：'
    expect(before).toContain('[Long-Term Story Memory]\n- 旧航线: OLD_CHAPTER_MARKER')
    expect(before).toContain(recall + 'OLD_TIMELINE_MARKER')
    const oldQuerySeq = old.agent.session.snapshotEvents().findLast(event => event.type === 'user/message')!.seq
    await old.handle.dispose()

    const writer = await ctx.sessionPersistence.open(id, 'write')
    try {
      if (!writer.truncateTo) throw new Error('当前存储未提供截断能力')
      expect((await writer.truncateTo(retained)).retainedCount).toBe(retained)
    } finally {
      await writer.close()
    }

    const rewritten = await writeTimeline('NEW_TIMELINE_MARKER')
    expect(rewritten.seqs).toEqual(old.seqs)
    expect(rewritten.logLength).toBe(old.logLength)
    expect(await store.listMemories(id)).toEqual([summary.memory])
    const after = await turn(rewritten.agent, question, '驶向北方。')
    const newQuerySeq = rewritten.agent.session.snapshotEvents().findLast(event => event.type === 'user/message')!.seq
    expect(newQuerySeq).toBe(oldQuerySeq)
    expect(after.filter(m => m.role === 'assistant').map(extractMessageText)).toContain('琥珀航标：NEW_TIMELINE_MARKER')
    expect(textOf(after)).toContain(recall + 'NEW_TIMELINE_MARKER')
    expect(textOf(after)).not.toContain('OLD_TIMELINE_MARKER')
    expect(textOf(after)).not.toContain('OLD_CHAPTER_MARKER')
    await rewritten.handle.dispose()
  })

  it('同一剧本分局推进：编辑后的双方正文原样进入下一轮和候选生成请求', async () => {
    const { create, turn, candidates, adapter, store, card } = await boot()
    const script = await store.importScript({
      title: '旅途', boundCardId: card.cardId,
      rawText: ['雾港始发', '穿越暗礁', '抵达北岸', '点亮灯塔'].map(line => line + '。'.repeat(500)).join('\n\n'),
    })
    const { agent: first } = await create('voyage-a')
    const { agent: second } = await create('voyage-b')
    const { session } = first
    await store.setSessionScriptCursor(session.id, script.id, 1)
    const draft = await turn(first, '旧稿：留下船票。', '旧稿：船已离开。')
    expect(textOf(draft)).toContain('[Current Script Segment #2/4]\n穿越暗礁')
    const events = session.snapshotEvents()
    const user = events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
    const assistant = events.find(event => event.type === 'assistant/message')
    if (user?.type !== 'user/message' || !assistant) throw new Error('未生成可编辑的对话楼层')
    const playerText = '我出示船票。\n“请让我上船。”'
    const storyText = '她递来缆绳。\n“欢迎登船！”'
    session.append('tavern/message-edited', {
      targetSeq: user.seq, editor: 'user',
      message: freezeMessage({
        id: user.data.id, role: 'user', source: { kind: 'tavern-edit', editor: 'user', baseKind: 'user' },
        content: [{ type: 'text', text: playerText }],
      }),
    })
    session.append('tavern/message-edited', {
      targetSeq: assistant.seq, swipeIndex: 0, editor: 'assistant',
      message: freezeMessage({
        id: assistant.data.message.id, role: 'assistant', source: { kind: 'tavern-edit', editor: 'assistant', baseKind: 'model' },
        content: [{ type: 'text', text: storyText }],
      }),
    })

    const guidance = '留意船舱'
    const suggestion = { kind: 'action', text: '俯身敲响船舱的木门' }
    adapter.background = JSON.stringify({ candidates: [suggestion] })
    const start = adapter.requests.length
    const generated = await candidates(first, guidance)
    expect(generated).toMatchObject({ candidates: [suggestion] })
    const generatedRequests = adapter.requests.slice(start)
    expect(generatedRequests.map(request => request.model)).toEqual([backgroundModel.model])
    const prompt = textOf(generatedRequests[0]!.messages)
    expect(prompt).toContain(playerText)
    expect(prompt).toContain(storyText)
    expect(prompt).not.toContain('旧稿')
    const view = await candidates(first)
    expect(view).toMatchObject({ candidatesTargetSeq: assistant.seq, candidatesGuidance: guidance, candidates: [suggestion] })
    expect(await candidates(second)).toMatchObject({ candidates: [] })

    const edited = await turn(first, '查看航线。', '潮水涨了。')
    expect(edited.filter(m => m.source?.kind === 'tavern-edit').map(m => [m.role, extractMessageText(m)]))
      .toEqual([['user', playerText], ['assistant', storyText]])
    expect(textOf(edited)).not.toContain('旧稿')
    expect(textOf(edited)).toContain('[Current Script Segment #3/4]\n抵达北岸')
    expect(textOf(edited)).not.toContain('雾港始发')

    const other = textOf(await turn(second, '第一次出航。', '风平浪静。'))
    expect(other).toContain('[Current Script Segment #1/4]\n雾港始发')
    for (const foreign of ['抵达北岸', playerText, storyText]) expect(other).not.toContain(foreign)
    expect(await store.getSessionScriptCursor(session.id, script.id)).toBe(3)
    expect(await store.getSessionScriptCursor(second.session.id, script.id)).toBe(1)
    expect(await store.getScript(script.id)).toEqual(script)
  })
})
