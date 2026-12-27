/**
 * The on-demand history recall tools: keyword search over earlier floors and
 * floor-range reads. Both are read-only over the folded session surface, so the
 * tests drive a real session with several floors and assert what the model sees.
 */
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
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
import ToolRuntime, { type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it } from 'vitest'
import applyHistoryRecall, { buildTavernHistoryRecallTools } from '../src/history-recall-tools.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/**
 * Boot a session holding the given floors, in order, as user/assistant pairs.
 * @param floors - Each floor's role and text.
 * @returns the context, the agent whose session holds the floors, and a run context for the tools.
 */
async function bootWithFloors(floors: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[]) {
  const ctx = new Context()
  contexts.push(ctx)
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
  await ctx.plugin(applyHistoryRecall)
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const { agent } = await ctx.agents.create({
    sessionId: SessionId('sess-recall'),
    agentOptions: { provider: 'mock', model: 'mock-recall' },
  })
  for (const floor of floors) {
    if (floor.role === 'user') {
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: floor.text }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    } else {
      agent.session.append('tavern/greeting', {
        cardId: 'card-recall',
        cardName: '回忆测试卡',
        greetingIndex: 0,
        greetingTotal: 1,
        message: {
          id: 'msg_g' as never,
          role: 'assistant',
          content: [{ type: 'text', text: floor.text }],
          source: { kind: 'tavern-greeting', cardId: 'card-recall', cardName: '回忆测试卡', greetingIndex: 0, greetingTotal: 1 },
        },
      }, { surfaceOp: 'append' })
    }
  }

  const runCtx: ToolRunContext = {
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
  const tools = new Map(buildTavernHistoryRecallTools(ctx).map(t => [t.name, t]))
  return { ctx, agent, runCtx, tools }
}

describe('history recall tools', () => {
  it('searches earlier floors newest-first and returns bounded snippets', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '我把黄铜钥匙藏在了钟楼的第三块砖下面。' },
      { role: 'assistant', text: '守钟人点了点头，转身走向钟楼。' },
      { role: 'user', text: '你还记得钥匙在哪里吗？' },
      { role: 'assistant', text: '黄铜钥匙在钟楼里，第三块砖。' },
    ])

    const out = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '钥匙' },
      runCtx,
    ) as string) as { totalFloors: number; matches: { floor: number; role: string; snippet: string }[] }

    expect(out.totalFloors).toBe(4)
    // Newest first, so the model reads the most recent mention first.
    expect(out.matches.map(m => m.floor)).toEqual([4, 3, 1])
    expect(out.matches[0]!.role).toBe('assistant')
    expect(out.matches[0]!.snippet).toContain('黄铜钥匙在钟楼里')

    // A limit bounds the result, keeping the newest matches.
    const capped = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '钥匙', limit: 2 },
      runCtx,
    ) as string) as { matches: { floor: number }[] }
    expect(capped.matches.map(m => m.floor)).toEqual([4, 3])

    // A limit above the cap is clamped rather than honored.
    const clamped = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '钥匙', limit: 99 },
      runCtx,
    ) as string) as { matches: unknown[] }
    expect(clamped.matches).toHaveLength(3)

    // A phrase that appears nowhere matches nothing.
    const absent = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '左轮手枪' },
      runCtx,
    ) as string) as { totalFloors: number; matches: unknown[] }
    expect(absent.totalFloors).toBe(4)
    expect(absent.matches).toEqual([])
  })

  it('reports an empty query without searching', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '钟楼的门没有锁。' },
    ])
    const out = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '   ' },
      runCtx,
    ) as string) as { matches: unknown[]; note: string }
    expect(out.matches).toEqual([])
    expect(out.note).toBe('Empty query')
  })

  it('reads a floor range and clamps an out-of-range request', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '第一层正文' },
      { role: 'assistant', text: '第二层正文' },
      { role: 'user', text: '第三层正文' },
    ])

    const range = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 2, toFloor: 3 },
      runCtx,
    ) as string) as { totalFloors: number; floors: { floor: number; role: string; text: string }[] }
    expect(range.totalFloors).toBe(3)
    expect(range.floors.map(f => f.floor)).toEqual([2, 3])
    expect(range.floors[0]!.text).toBe('第二层正文')

    // Omitting toFloor reads exactly that one floor.
    const single = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1 },
      runCtx,
    ) as string) as { floors: { floor: number; text: string }[] }
    expect(single.floors).toEqual([{ floor: 1, role: 'user', text: '第一层正文' }])

    // An inverted range collapses to its start rather than returning nothing.
    const inverted = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 3, toFloor: 1 },
      runCtx,
    ) as string) as { floors: { floor: number }[] }
    expect(inverted.floors.map(f => f.floor)).toEqual([3])

    // A range past the end is clamped to the floors that exist.
    const past = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 2, toFloor: 99 },
      runCtx,
    ) as string) as { floors: { floor: number }[] }
    expect(past.floors.map(f => f.floor)).toEqual([2, 3])
  })

  it('caps a wide range at eight floors and truncates a long floor', async () => {
    const long = '长'.repeat(5000)
    const { runCtx, tools } = await bootWithFloors(
      Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
        text: i === 0 ? long : `第${String(i + 1)}层`,
      })),
    )

    const wide = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1, toFloor: 12 },
      runCtx,
    ) as string) as { totalFloors: number; floors: { floor: number; text: string }[] }
    expect(wide.totalFloors).toBe(12)
    expect(wide.floors).toHaveLength(8)
    expect(wide.floors.map(f => f.floor)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(wide.floors[0]!.text).toHaveLength(4000)
  })

  it('answers with no floors when the run context names no session', async () => {
    const { ctx, runCtx, tools } = await bootWithFloors([])
    // `agent` is a required member, so a run context without one is only
    // reachable where a caller builds it by hand; the tools still read it
    // defensively because a missing session must answer empty, not throw.
    const detached: ToolRunContext = { ...runCtx, agent: undefined as never }

    const search = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '钥匙' },
      detached,
    ) as string) as { totalFloors: number; matches: unknown[] }
    expect(search.totalFloors).toBe(0)
    expect(search.matches).toEqual([])

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1 },
      detached,
    ) as string) as { floors: unknown[] }
    expect(read.floors).toEqual([])
    expect(ctx).toBeDefined()
  })

  it('registers both tools through the plugin entry', async () => {
    const { ctx } = await bootWithFloors([])
    expect(ctx.tools.get('tavern_search_history')).toBeDefined()
    expect(ctx.tools.get('tavern_read_history_floor')).toBeDefined()
  })

  it('renders each tool result as a single text block', async () => {
    const { tools } = await bootWithFloors([])
    for (const tool of tools.values()) {
      expect(tool.output.render({}, '结果文本'), tool.name).toEqual([{ type: 'text', text: '结果文本' }])
    }
  })

  it('answers with no floors when the agent names a session that is not loaded', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '有正文的一层' },
    ])
    // The agent id is what addresses the session, so an id the store does not
    // hold must answer empty rather than throw.
    const unknown: ToolRunContext = { ...runCtx, agent: { id: 'no-such-session' } as never }

    const search = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '正文' },
      unknown,
    ) as string) as { totalFloors: number; matches: unknown[] }
    expect(search.totalFloors).toBe(0)
    expect(search.matches).toEqual([])

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1 },
      unknown,
    ) as string) as { floors: unknown[] }
    expect(read.floors).toEqual([])
  })

  it('skips a floor whose role is neither player nor story', async () => {
    const { agent, runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '第一层正文' },
    ])
    // A system message folds to a surface node but is not a story floor.
    agent.session.append('system/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'msg_s' as never,
        role: 'system',
        content: [{ type: 'text', text: '系统提示' }],
        source: { kind: 'system-prompt' },
      },
    }, { surfaceOp: 'append' })

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1, toFloor: 9 },
      runCtx,
    ) as string) as { totalFloors: number; floors: { floor: number; role: string }[] }
    expect(read.totalFloors).toBe(1)
    expect(read.floors.map(f => f.role)).toEqual(['user'])
  })

  it('reads only the text blocks of a floor that also carries an image', async () => {
    const { agent, runCtx, tools } = await bootWithFloors([])
    agent.session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: '图前的正文' },
        { type: 'image', attachment: { attachmentId: AttachmentId('att-1'), name: 'a.png', bytes: 4, mediaType: 'image/png', width: 4, height: 4 } },
        { type: 'text', text: '图后的正文' },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1 },
      runCtx,
    ) as string) as { floors: { text: string }[] }
    expect(read.floors[0]!.text).toBe('图前的正文图后的正文')
  })

  it('omits the leading and trailing ellipsis at the edges of a floor', async () => {
    const { runCtx, tools } = await bootWithFloors([
      // The phrase starts the floor, so no leading ellipsis.
      { role: 'user', text: '钥匙在钟楼里，后面还有别的正文。' },
      // The phrase ends the floor, so no trailing ellipsis.
      { role: 'assistant', text: '前面还有别的正文，最后提到钥匙' },
      // The phrase sits in the middle, so both ellipses appear.
      { role: 'user', text: `${'前'.repeat(200)}钥匙${'后'.repeat(200)}` },
    ])

    const out = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '钥匙' },
      runCtx,
    ) as string) as { matches: { floor: number; snippet: string }[] }
    const byFloor = new Map(out.matches.map(m => [m.floor, m.snippet]))

    expect(byFloor.get(1)?.startsWith('…')).toBe(false)
    expect(byFloor.get(2)?.endsWith('…')).toBe(false)
    expect(byFloor.get(3)?.startsWith('…')).toBe(true)
    expect(byFloor.get(3)?.endsWith('…')).toBe(true)
  })

  it('reads from the first floor when fromFloor is zero or absent', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '第一层正文' },
      { role: 'assistant', text: '第二层正文' },
    ])

    // A zero start falls back to the first floor.
    const zero = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 0, toFloor: 2 },
      runCtx,
    ) as string) as { floors: { floor: number }[] }
    expect(zero.floors.map(f => f.floor)).toEqual([1, 2])
  })

  it('strips MVU protocol XML from recalled assistant prose', async () => {
    const { runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '钟楼的门开了吗？' },
      {
        role: 'assistant',
        text: '守钟人推开门，<UpdateVariable><SetVariable path="$stats.trust" value="2" /></UpdateVariable>尘土在光里浮动。<mvu><SetVariable path="$flags.bell" value="true" /></mvu>',
      },
    ])

    const searched = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '尘土' },
      runCtx,
    ) as string) as { totalFloors: number; matches: { floor: number; role: string; snippet: string }[] }
    expect(searched.totalFloors).toBe(2)
    expect(searched.matches).toHaveLength(1)
    expect(searched.matches[0]!.floor).toBe(2)
    expect(searched.matches[0]!.snippet).toBe('守钟人推开门，尘土在光里浮动。')
    expect(searched.matches[0]!.snippet).not.toContain('<UpdateVariable>')
    expect(searched.matches[0]!.snippet).not.toContain('<mvu>')

    // Searching for protocol text itself finds no hidden XML.
    const protocol = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: 'SetVariable' },
      runCtx,
    ) as string) as { matches: unknown[] }
    expect(protocol.matches).toEqual([])

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 2 },
      runCtx,
    ) as string) as { floors: { floor: number; role: string; text: string }[] }
    expect(read.floors).toEqual([{
      floor: 2,
      role: 'assistant',
      text: '守钟人推开门，尘土在光里浮动。',
    }])
  })

  it('keeps user prose as-is while not counting injected user-role messages as floors', async () => {
    const { agent, runCtx, tools } = await bootWithFloors([
      { role: 'user', text: '第一层正文' },
      { role: 'assistant', text: '第二层正文' },
    ])
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '触发指令，不是故事楼层' }],
      source: { kind: 'tavern-trigger', mode: 'regenerate', targetSeq: SessionSeq(2), swipeIndex: 0 },
    }), { surfaceOp: 'append' })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '快照注入，也不是故事楼层' }],
      source: { kind: 'system-prompt' },
    }), { surfaceOp: 'append' })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '第三层正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const read = JSON.parse(await tools.get('tavern_read_history_floor')!.execute(
      { fromFloor: 1, toFloor: 9 },
      runCtx,
    ) as string) as { totalFloors: number; floors: { floor: number; role: string; text: string }[] }
    expect(read.totalFloors).toBe(3)
    expect(read.floors.map(f => [f.floor, f.role, f.text])).toEqual([
      [1, 'user', '第一层正文'],
      [2, 'assistant', '第二层正文'],
      [3, 'user', '第三层正文'],
    ])

    const searched = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '不是故事楼层' },
      runCtx,
    ) as string) as { totalFloors: number; matches: unknown[] }
    expect(searched.totalFloors).toBe(3)
    expect(searched.matches).toEqual([])
  })

  it('includes imported tavern-import user floors in floor numbering and BM25 search', async () => {
    const { agent, runCtx, tools } = await bootWithFloors([
      { role: 'assistant', text: '雨夜钟表铺的开场。' },
    ])
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我带来了青铜星盘密匙。' }],
      source: { kind: 'tavern-import', format: 'jsonl', cardName: '林晚照' },
    }), { surfaceOp: 'append' })

    const searched = JSON.parse(await tools.get('tavern_search_history')!.execute(
      { query: '青铜星盘密匙' },
      runCtx,
    ) as string) as { totalFloors: number; matches: { floor: number; role: string }[] }
    expect(searched.totalFloors).toBe(2)
    expect(searched.matches).toHaveLength(1)
    expect(searched.matches[0]).toMatchObject({ floor: 2, role: 'user' })
  })
})
