/**
 * Integration tests for manual chapter summarization and the lightweight
 * session status radar HTTP endpoints.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary, { type TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type { TavernCastMember } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'

/** Scripted adapter whose replies the test controls and whose prompts are recorded. */
class ScriptedAdapter extends LlmAdapter {
  replies: string[] = []
  prompts: { system: string; user: string }[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const texts = options.messages.map(m => (m.content ?? [])
      .map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '')
      .join(''))
    this.prompts.push({ system: texts[0] ?? '', user: texts[1] ?? '' })
    const reply = this.replies.shift() ?? '{"title":"章节","content":"摘要"}'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Res {
  readonly status: number
  readonly json: Record<string, unknown>
  readonly text: string
}

interface Rig {
  readonly call: (method: string, path: string, body?: unknown) => Promise<Res>
  readonly sessionId: string
  readonly session: Session
  readonly assetStore: TavernAssetStore
  readonly adapter: ScriptedAdapter
  readonly context: Context
}

async function boot(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-chapter-radar-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
  const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
    isAuthenticated: () => true,
    authenticateApi: () => undefined,
    authorizeConnect: () => undefined,
    authorizeIndex: () => true,
    authenticatedUrl: (u: string) => u,
  } satisfies Partial<MockBrowserAuth>)
  await ctx.plugin((inner) => {
    const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
    service.admit = () => ({ peer: service.browserPeer })
  })

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock', model: 'mock' }),
  } as never)

  const sessionId = 'sess-chapter-radar'
  const session = ctx.sessions.create(SessionId(sessionId))
  const port = ctx.webServer.port!
  const call = (method: string, path: string, body?: unknown): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const serialized = body === undefined ? undefined : JSON.stringify(body)
      const headers: Record<string, string> = { host: `127.0.0.1:${port}` }
      if (serialized !== undefined) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = String(Buffer.byteLength(serialized))
      }
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try { json = JSON.parse(text || '{}') as Record<string, unknown> } catch { json = {} }
          resolve({ status: res.statusCode ?? 0, json, text })
        })
      })
      req.on('error', reject)
      if (serialized !== undefined) req.write(serialized)
      req.end()
    })
  return { call, sessionId, session, assetStore: ctx.tavernAssets.store, adapter, context: ctx }
}

/** Append one visible user/assistant turn to the session. */
function appendTurn(
  session: Session,
  userText: string,
  storyText: string,
  binding: { readonly cardId: string; readonly cardName: string } = { cardId: 'c1', cardName: 'Aria' },
): void {
  if (session.snapshotEvents().every(e => e.type !== 'tavern/card-bound')) {
    session.append('tavern/card-bound', {
      cardId: binding.cardId,
      cardName: binding.cardName,
      greetings: ['开场'],
      initialGreetingIndex: 0,
    })
  }
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: userText }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: session.snapshotEvents().length,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: storyText }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

function castMember(overrides: Partial<TavernCastMember> & { readonly id: string; readonly name: string }): TavernCastMember {
  return {
    sessionId: '',
    aliases: [],
    roleSummary: '',
    motivation: '',
    personality: '',
    appearance: '',
    outfit: '',
    speechStyle: '',
    relationships: '',
    updatedAt: 1,
    ...overrides,
  }
}

describe('POST /api/tavern/sessions/:sid/chapters/summarize', () => {
  const base = '/api/tavern/sessions/sess-chapter-radar/chapters/summarize'

  it('returns a null memory when there are no visible floors', async () => {
    const { call, adapter } = await boot()
    const res = await call('POST', base)
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ memory: null, totalFloors: 0, lastSummarizedFloor: 0 })
    expect(adapter.prompts).toHaveLength(0)
  })

  it('force-summarizes fewer floors than the interval and does not duplicate on the next call', async () => {
    const { call, session, adapter } = await boot()
    appendTurn(session, '我推开门。', 'Aria 抬起头，街道上忽然传来拔剑声。')
    adapter.replies = [
      JSON.stringify({ title: '第一章', content: '旅人走进酒馆，门外发生了争执。' }),
    ]

    const first = await call('POST', base, { force: true })
    expect(first.status).toBe(200)
    expect(first.json['totalFloors']).toBe(2)
    expect(first.json['lastSummarizedFloor']).toBe(2)
    expect(first.json['memory']).toMatchObject({
      kind: 'summary', title: '第一章', content: '旅人走进酒馆，门外发生了争执。',
      floorStart: 1, floorEnd: 2, pinned: false,
    })
    expect(adapter.prompts).toHaveLength(1)
    expect(adapter.prompts[0]?.user).toContain('第 1 至第 2 楼剧情')

    const second = await call('POST', base, { force: true })
    expect(second.status).toBe(200)
    expect(second.json).toEqual({ memory: null, totalFloors: 2, lastSummarizedFloor: 2 })
    expect(adapter.prompts).toHaveLength(1)
  })

  it('honours force: false and skips until the configured interval accumulates', async () => {
    const { call, session, adapter } = await boot()
    appendTurn(session, '我推开门。', 'Aria 抬起头。')
    const quiet = await call('POST', base, { force: false })
    expect(quiet.status).toBe(200)
    expect(quiet.json).toEqual({ memory: null, totalFloors: 2, lastSummarizedFloor: 0 })
    expect(adapter.prompts).toHaveLength(0)

    appendTurn(session, '继续。', '她递来一杯热茶。')
    appendTurn(session, '再继续。', '雨声盖过了脚步。')
    appendTurn(session, '然后呢？', '门外的灯灭了。')
    appendTurn(session, '我走近。', '柜台后只剩下一张纸条。')
    adapter.replies = [JSON.stringify({ title: '第二章', content: '四轮之后终于汇总。' })]

    const done = await call('POST', base, { force: false })
    expect(done.status).toBe(200)
    expect(done.json['memory']).toMatchObject({ title: '第二章', floorStart: 1, floorEnd: 10 })
    expect(done.json['lastSummarizedFloor']).toBe(10)
    expect(adapter.prompts).toHaveLength(1)
  })

  it('rejects a non-boolean force and reports a missing session', async () => {
    const { call, adapter } = await boot()
    for (const force of ['true', 1, null, {}]) {
      const res = await call('POST', base, { force })
      expect(res.status).toBe(400)
      expect(res.json['code']).toBe('BAD_REQUEST')
    }
    expect((await call('POST', '/api/tavern/sessions/missing-session/chapters/summarize')).status).toBe(404)
    expect(adapter.prompts).toHaveLength(0)
  })
})

describe('GET /api/tavern/sessions/:sid/radar', () => {
  const base = '/api/tavern/sessions/sess-chapter-radar/radar'

  it('reports floor progress and active cast including presentInScene and text-mentioned members', async () => {
    const { call, session, assetStore } = await boot()
    appendTurn(
      session,
      '我问起那件事。',
      'Aria 拔剑挡在门前，Mira 从档案室赶来，警告我别过去。',
    )
    await assetStore.upsertMemory(session.id, {
      kind: 'summary', title: '旧章', content: '已归档', floorStart: 1, floorEnd: 1, pinned: false,
    })
    await assetStore.upsertCastMember(session.id, castMember({
      id: 'aria', name: 'Aria', aliases: ['酒保'], presentInScene: true,
      relationshipStage: 'wary ally',
      currentState: { mood: '紧张', location: '吧台' },
      updatedAt: 1,
    }))
    await assetStore.upsertCastMember(session.id, castMember({
      id: 'mira', name: 'Mira', updatedAt: 2,
    }))
    await assetStore.upsertCastMember(session.id, castMember({
      id: 'dorian', name: 'Dorian', updatedAt: 3,
    }))

    const res = await call('GET', base)
    expect(res.status).toBe(200)
    expect(res.json['totalFloors']).toBe(2)
    expect(res.json['lastSummarizedFloor']).toBe(1)
    expect(res.json['unsummarizedFloors']).toBe(1)
    expect(res.json['activeCast']).toEqual([
      {
        id: 'aria', name: 'Aria', relationshipStage: 'wary ally', mood: '紧张', location: '吧台',
      },
      { id: 'mira', name: 'Mira' },
    ])
    // Combat text activates the built-in combat skill.
    expect(res.json['activatedSkills']).toEqual([
      { id: 'builtin-combat', name: '动作交锋与节奏控制', sceneType: 'combat' },
    ])
  })

  it('returns empty activatedSkills when injectWritingSkills is false or promptMode is minimal', async () => {
    const { call, session, context } = await boot()
    appendTurn(session, '我抬眼望去。', 'Aria 拔剑挡在门前，combat 一触即发。')

    const first = await call('GET', base)
    expect(first.status).toBe(200)
    expect(first.json['activatedSkills']).toEqual([
      { id: 'builtin-combat', name: '动作交锋与节奏控制', sceneType: 'combat' },
    ])

    context.sessions.get(SessionId('sess-chapter-radar'))!.append('tavern/settings-updated', {
      injectWritingSkills: false, updatedAt: 1,
    })
    const disabled = await call('GET', base)
    expect(disabled.status).toBe(200)
    expect(disabled.json['activatedSkills']).toEqual([])

    context.sessions.get(SessionId('sess-chapter-radar'))!.append('tavern/settings-updated', {
      injectWritingSkills: true, promptMode: 'minimal', updatedAt: 2,
    })
    const minimal = await call('GET', base)
    expect(minimal.status).toBe(200)
    expect(minimal.json['activatedSkills']).toEqual([])
  })

  it('reports a missing session as 404', async () => {
    const { call } = await boot()
    const res = await call('GET', '/api/tavern/sessions/missing-session/radar')
    expect(res.status).toBe(404)
    expect(res.json['error']).toBe('SESSION_NOT_FOUND')
  })
})

describe('GET /api/tavern/sessions/:sid/mvu', () => {
  const base = '/api/tavern/sessions/sess-chapter-radar/mvu'

  it('returns active card metadata, scenario worldbook ids, and stripped recent floor previews', async () => {
    const { call, session, assetStore, context } = await boot()
    const card = await assetStore.importCardBuffer(
      Buffer.from(JSON.stringify({
        name: 'Aria',
        first_mes: '开场',
        tags: ['酒馆', '奇幻'],
      })),
      'aria.json',
    )
    const dir = join(tempDirs.at(-1)!, 'ws-aria')
    await assetStore.upsertScenario({
      workspaceId: 'ws-aria', title: 'Aria 剧本', directory: dir,
      worldInfoIds: ['book-1', 'book-2'], regexIds: [],
    })
    context.provide('workspaceRegistry', {
      list: () => [{
        id: 'ws-aria',
        title: 'Aria 剧本',
        directory: dir,
        path: dir,
        sessionIds: [session.id],
      }],
    } as never)

    appendTurn(session, '我推开门。', '第一段  描述\n\n<UpdateVariable>\n{"hp": 10}\n</UpdateVariable>\n\nAria 抬起头来。', {
      cardId: card.cardId, cardName: card.name,
    })
    appendTurn(session, '你好。', '第二段：' + '很长很长的叙述'.repeat(12), {
      cardId: card.cardId, cardName: card.name,
    })

    const res = await call('GET', base)
    expect(res.status).toBe(200)
    expect(res.json['cardId']).toBe(card.cardId)
    expect(res.json['cardName']).toBe('Aria')
    expect(res.json['cardTags']).toEqual(['酒馆', '奇幻'])
    expect(res.json['worldBookIds']).toEqual(['book-1', 'book-2'])

    const floors = res.json['recentFloors'] as {
      readonly floor: number
      readonly seq: number
      readonly role: string
      readonly preview: string
    }[]
    expect(floors.map(f => f.floor)).toEqual([1, 2, 3, 4])
    expect(floors.map(f => f.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(floors[0]?.seq).toBeLessThan(floors[1]!.seq)
    expect(floors[1]?.seq).toBeLessThan(floors[2]!.seq)
    expect(floors[2]?.seq).toBeLessThan(floors[3]!.seq)
    expect(floors[1]?.preview).toBe('第一段 描述 Aria 抬起头来。')
    expect(floors[1]?.preview).not.toContain('UpdateVariable')
    expect(floors[3]?.preview).toHaveLength(60)
  })

  it('keeps only the last 20 floors and falls back to the binding event for card metadata', async () => {
    const { call, session } = await boot()
    for (let i = 1; i <= 22; i++) appendTurn(session, `用户${String(i)}`, `故事${String(i)}`)

    const res = await call('GET', base)
    expect(res.status).toBe(200)
    expect(res.json['cardId']).toBe('c1')
    expect(res.json['cardName']).toBe('Aria')
    expect(res.json['cardTags']).toBeUndefined()
    expect(res.json['worldBookIds']).toBeUndefined()
    const floors = res.json['recentFloors'] as { readonly floor: number; readonly preview: string }[]
    expect(floors).toHaveLength(20)
    expect(floors[0]?.floor).toBe(25)
    expect(floors[19]?.floor).toBe(44)
    expect(floors.map(f => f.preview)).toEqual([
      '用户13', '故事13', '用户14', '故事14', '用户15', '故事15',
      '用户16', '故事16', '用户17', '故事17', '用户18', '故事18',
      '用户19', '故事19', '用户20', '故事20', '用户21', '故事21',
      '用户22', '故事22',
    ])
  })
})
