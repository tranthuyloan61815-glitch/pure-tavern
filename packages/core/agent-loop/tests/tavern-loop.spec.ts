import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createSystemMessage, createTavernGreetingMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function tavernLoopHarness(responses: string[]) {
  const adapter = new MockAdapter(responses.map(text => textResponse(text)))
  const ctx = new Context()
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
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter }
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

describe('Pure Tavern ReactLoopAgent extensions', () => {
  it('assembles dynamic outbound prompts via agent/assemble-request without polluting session log', async () => {
    const { ctx, adapter } = await tavernLoopHarness(['First reply after greeting!'])
    try {
      const injectedSystem = createSystemMessage('Roleplay Card: Aria\nWorldInfo: Misty Tavern')
      ctx.on('agent/assemble-request', async (_payload, next) => {
        const base = await next()
        return [injectedSystem, ...base]
      })

      const { agent } = await ctx.agents.create({
        sessionId: SessionId('tavern-assemble'),
        agentOptions: { provider: 'mock', model: 'mock-model' },
      })
      const greetingMsg = createTavernGreetingMessage({
        cardId: 'card-aria',
        cardName: 'Aria',
        greetingIndex: 0,
        greetingTotal: 1,
        content: [{ type: 'text', text: 'Welcome in from the rain.' }],
      })
      const greeting = agent.session.append('tavern/greeting', {
        cardId: 'card-aria',
        cardName: 'Aria',
        greetingIndex: 0,
        greetingTotal: 1,
        message: greetingMsg,
      }, { surfaceOp: 'append' })

      const idle = waitForIdle(ctx, agent)
      // 无需注入假 user/message，直接触发在开场白之后由 AI 继续演绎
      agent.followup(createUserMessage({
        content: [],
        source: { kind: 'tavern-trigger', mode: 'reply', targetSeq: greeting.seq },
      }))
      await idle

      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]!.messages.map(m => ({ role: m.role, content: m.content }))).toEqual([
        { role: 'system', content: [{ type: 'text', text: 'Roleplay Card: Aria\nWorldInfo: Misty Tavern' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Welcome in from the rain.' }] },
      ])

      // 会话持久日志里绝不包含任何伪造的 user/message 或注入式 system/message
      const persistedUserMessages = agent.session.snapshotEvents().filter(e => e.type === 'user/message')
      expect(persistedUserMessages).toHaveLength(0)
      expect(agent.session.deriveMessages().map(m => m.content)).toEqual([
        [{ type: 'text', text: 'Welcome in from the rain.' }],
        [{ type: 'text', text: 'First reply after greeting!' }],
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('settles regenerate onto tavern/swipe-added and continue onto tavern/message-edited cleanly', async () => {
    const { ctx, adapter } = await tavernLoopHarness([
      'First candidate',
      'Second candidate',
      ' and continued!',
    ])
    try {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('tavern-swipe-continue'),
        agentOptions: { provider: 'mock', model: 'mock-model' },
      })

      // Turn 1: 普通用户输入
      let idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Say hello.' }],
        source: { kind: 'user' },
      }))
      await idle

      const nodesAfterTurn1 = [...agent.session.surface.nodes]
      const floorEvent = agent.session.snapshotEvents().findLast(e => e.type === 'assistant/message')!
      expect(agent.session.deriveMessages().map(m => m.content)).toEqual([
        [{ type: 'text', text: 'Say hello.' }],
        [{ type: 'text', text: 'First candidate' }],
      ])

      // Regenerate Swipe 1 -> 直接生成并激活到同一个楼层 targetSeq，surface 节点位置完全不变
      idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({
        content: [],
        source: { kind: 'tavern-trigger', mode: 'regenerate', targetSeq: floorEvent.seq, swipeIndex: 1 },
      }))
      await idle

      expect(agent.session.surface.nodes).toEqual(nodesAfterTurn1)
      expect(agent.session.deriveMessages().map(m => m.content)).toEqual([
        [{ type: 'text', text: 'Say hello.' }],
        [{ type: 'text', text: 'Second candidate' }],
      ])

      // Continue 原地续写合并已有 Swipe 文本，surface 节点依然保持原位
      idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({
        content: [],
        source: { kind: 'tavern-trigger', mode: 'continue', targetSeq: floorEvent.seq, swipeIndex: 1 },
      }))
      await idle

      expect(adapter.requests).toHaveLength(3)
      expect(agent.session.surface.nodes).toEqual(nodesAfterTurn1)
      expect(agent.session.deriveMessages().map(m => m.content)).toEqual([
        [{ type: 'text', text: 'Say hello.' }],
        [{ type: 'text', text: 'Second candidate and continued!' }],
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
