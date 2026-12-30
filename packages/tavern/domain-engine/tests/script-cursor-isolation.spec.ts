import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, { LlmAdapter, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import TavernDomainEngine from '../src/index.ts'
import { assembleTavernMessages } from '../src/prompt-assembler.ts'

class StoryAdapter extends LlmAdapter {
  override async *stream(): AsyncIterable<StreamChunk> {
    const text = '钟声从城墙上传来。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('同一剧本的多会话进度', () => {
  let dir: string
  let ctx: Context

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-script-route-'))
    ctx = new Context()
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    type BrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
    const auth = Object.assign({} as BrowserAuth, {
      isAuthenticated: () => true,
      authenticateApi: () => undefined,
      authorizeConnect: () => undefined,
      authorizeIndex: () => true,
      authenticatedUrl: (u: string) => u,
    } satisfies Partial<BrowserAuth>)
    await ctx.plugin((inner) => {
      const connection = new HostConnectionService(inner, ['127.0.0.1'], auth)
      connection.admit = () => ({ peer: connection.browserPeer })
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
    await ctx.plugin(TavernDomainEngine)
    ctx.llm.registerAdapter(['mock'], new StoryAdapter())
  })

  afterEach(async () => {
    await Promise.all(ctx.sessions.list().map(session => ctx.tavern.backgroundRunner.waitForSettlement(session.id)))
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  async function call(path: string, body?: object) {
    const response = await fetch(`http://127.0.0.1:${ctx.webServer.port}/api/tavern/sessions/${path}`, body === undefined
      ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const json: unknown = await response.json()
    return { status: response.status, json }
  }

  async function prepare(binding: '剧目' | '角色卡') {
    const { store } = ctx.tavernAssets
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '旅人', first_mes: '出发。' })))
    const script = await store.importScript({
      id: 'journey', title: '旅程',
      rawText: ['启程', '渡河', '过山', '入城'].map(title => title + '。'.repeat(500)).join('\n\n'),
      ...(binding === '角色卡' ? { boundCardId: card.cardId } : {}),
    })
    if (binding === '剧目') {
      await store.upsertScenario({ workspaceId: 'journey-workspace', title: '旅程', directory: dir, scriptId: script.id })
    }
    const create = async (id: string) => {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId(id), meta: { cwd: dir }, agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.session.append('tavern/card-bound', {
        cardId: card.cardId, cardName: card.name, cardRevisionId: card.cardRevisionId,
        greetings: [...card.greetings], initialGreetingIndex: 0,
      })
      return agent
    }
    return { store, script, first: await create('A'), second: await create('B') }
  }

  it.each(['剧目', '角色卡'] as const)('共享%s绑定的剧本时，并发组装的出站提示词各自包含当前分幕', async (binding) => {
    const { store, script, first, second } = await prepare(binding)
    await store.setSessionScriptCursor(first.session.id, script.id, 3)
    const scenario = await store.getScenario('journey-workspace')
    const assemble = async (session: typeof first.session) => {
      const messages = await assembleTavernMessages({
        session,
        scenario,
        assetStore: store,
        config: DEFAULT_TAVERN_CONFIG,
        baseMessages: [createUserMessage({ content: [{ type: 'text', text: '继续。' }], source: { kind: 'user' } })],
      })
      return messages.flatMap(message => message.content.map(part => part.type === 'text' ? part.text : '')).join('\n')
    }
    const [a, b] = await Promise.all([assemble(first.session), assemble(second.session)])
    expect(a).toContain('[Current Script Segment #4/4]\n入城')
    expect(a).not.toContain('启程')
    expect(b).toContain('[Current Script Segment #1/4]\n启程')
    expect(b).not.toContain('入城')
    expect(await store.getSessionScriptCursor(second.session.id, script.id)).toBeNull()
    expect(await store.getScript(script.id)).toEqual(script)
  })

  it.each(['剧目', '角色卡'] as const)('通过%s绑定时，手动跳转和正常回合仅推进本局', async (binding) => {
    const { store, script, first } = await prepare(binding)
    const set = await call('A/scripts/journey/cursor', { cursorIndex: 2 })
    expect(set).toMatchObject({ status: 200, json: { script: { id: script.id, cursorIndex: 2 } } })
    first.followup(createUserMessage({ content: [{ type: 'text', text: '继续。' }], source: { kind: 'user' } }))
    await first.whenIdle()
    expect(await store.getSessionScriptCursor('A', script.id)).toBe(3)
    expect(await store.getSessionScriptCursor('B', script.id)).toBeNull()
    for (const [sid, cursorIndex] of [['A', 3], ['B', 0]] as const) {
      const snapshot = { id: script.id, cursorIndex }
      expect(await call(`${sid}/mvu`)).toMatchObject({ status: 200, json: { scriptId: script.id, activeScript: snapshot } })
      expect(await call(`${sid}/scripts`)).toMatchObject({ status: 200, json: { scripts: [snapshot] } })
    }
    expect(await store.getScript(script.id)).toEqual(script)
  })

  it('拒绝不存在的会话或剧本、缺少游标和无效分幕，失败后保留最后一次成功的进度', async () => {
    const { store, script } = await prepare('角色卡')
    const path = 'A/scripts/journey/cursor'
    expect(await call(path, { cursorIndex: 3 })).toMatchObject({ status: 200, json: { script: { cursorIndex: 3 } } })
    for (const body of [{}, { cursorIndex: null }, { cursorIndex: '1' }, { cursorIndex: -1 }, { cursorIndex: 1.4 }, { cursorIndex: 4 }]) {
      expect(await call(path, body)).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST' } })
    }
    expect((await call('missing/scripts/journey/cursor', { cursorIndex: 0 })).status).toBe(404)
    expect((await call('A/scripts/missing/cursor', { cursorIndex: 0 })).status).toBe(404)
    expect((await call('missing/scripts')).status).toBe(404)
    expect(await store.getSessionScriptCursor('A', script.id)).toBe(3)
    expect(await store.getScript(script.id)).toEqual(script)
  })
})
