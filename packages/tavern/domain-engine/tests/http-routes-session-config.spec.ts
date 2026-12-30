import { mkdtemp, rm } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import { handleSessionRoutes } from '../src/routes/sessions.ts'
import { pathSegments } from '../src/routes/shared.ts'
import { createRouteRequest } from './route-request.ts'

describe('酒馆会话配置路由', () => {
  const sessionId = SessionId('session-config')
  const missingId = SessionId('missing')
  let dir: string
  let ctx: Context
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-session-config-'))
    ctx = new Context()
    await ctx.plugin(SessionStore)
    ctx.sessions.create(sessionId)
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  async function call(method: string, resource: string, body?: unknown, id = sessionId) {
    const url = new URL(`http://localhost/api/tavern/sessions/${id}/${resource}`)
    const req = createRouteRequest(method, url.pathname, body)
    const res = new ServerResponse(req)
    const end = vi.spyOn(res, 'end').mockReturnValue(res)
    const handled = await handleSessionRoutes({
      ctx, assetStore: store, config: ConfigSchema({}), req, res, method, url, segs: pathSegments(url.pathname),
    })
    const raw: unknown = end.mock.calls[0]?.[0]
    const json: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined
    return { handled, status: res.statusCode, json }
  }

  it('作者注首次只保存内容时保持关闭，显式开启后局部更新保留开关', async () => {
    const content = '保持悬念'
    expect((await call('GET', 'authors-note')).json).toMatchObject({ authorsNote: { enabled: false } })
    const saved = await call('PATCH', 'authors-note', { content })
    expect(saved).toMatchObject({ status: 200, json: { authorsNote: { content, enabled: false } } })
    expect((await store.getSessionConfig(sessionId))?.authorsNote).toMatchObject({ content, enabled: false })
    await call('PATCH', 'authors-note', { enabled: true })
    await call('PATCH', 'authors-note', { depth: 2 })
    expect((await call('GET', 'authors-note')).json).toMatchObject({ authorsNote: { content, enabled: true, depth: 2 } })
  })

  const configs = [
    { resource: 'auto-recall', body: { autoRecallTopK: 5 } },
    { resource: 'authors-note', body: { content: '保持悬念' } },
    { resource: 'context-budget', body: { maxContextTokens: 2048 } },
    { resource: 'group', body: { enabled: true } },
  ]
  const writes = [
    ...configs.flatMap(config => ['PATCH', 'PUT'].map(method => ({ ...config, method }))),
    { method: 'POST', resource: 'group/next-speaker', body: { cardId: 'speaker' } },
  ]

  it.each(writes)('$method $resource 不给不存在的会话创建配置', async ({ method, resource, body }) => {
    const response = await call(method, resource, body, missingId)
    expect(response).toEqual({ handled: true, status: 404, json: { error: 'SESSION_NOT_FOUND' } })
    expect(await store.getSessionConfig(missingId)).toBeNull()
  })

  it.each([
    ...writes,
    ...configs.map(config => ({ ...config, method: 'GET' })),
    { method: 'POST', resource: 'settings', body: { autoCandidates: true } },
  ])(
    '$method $resource 遇到多余路径段时交回上层分派且不写入',
    async ({ method, resource, body }) => {
      const response = await call(method, `${resource}/extra`, method === 'GET' ? undefined : body)
      expect(response.handled).toBe(false)
      expect(response.json).toBeUndefined()
      expect(await store.getSessionConfig(sessionId)).toBeNull()
    },
  )

  it('有效会话的读写保留各项配置，未加载会话仍能读取已保存的配置', async () => {
    for (const { resource, body } of configs) {
      expect((await call('PUT', resource, body)).status).toBe(200)
    }
    expect(await store.getSessionConfig(sessionId)).toMatchObject({
      autoRecallTopK: 5,
      authorsNote: { content: '保持悬念', enabled: false },
      contextBudget: { maxContextTokens: 2048 },
      groupConfig: { enabled: true },
    })
    await store.updateSessionConfig(missingId, { autoRecallTopK: 7 })
    const response = await call('GET', 'auto-recall', undefined, missingId)
    expect(response).toMatchObject({ status: 200, json: { autoRecallTopK: 7 } })
    expect((await call('PATCH', 'auto-recall', { autoRecallTopK: 1 }, missingId)).status).toBe(404)
    expect((await store.getSessionConfig(missingId))?.autoRecallTopK).toBe(7)
  })

  it.each(['', ' \t\n ', null])('指定下一位发言人时用 %j 清除原指定', async (cardId) => {
    const set = await call('POST', 'group/next-speaker', { cardId: '  speaker  ' })
    expect(set.json).toMatchObject({ group: { nextSpeakerCardId: 'speaker' } })
    const cleared = await call('POST', 'group/next-speaker', { cardId })
    expect(cleared).toMatchObject({ status: 200, json: { group: { nextSpeakerCardId: null } } })
    expect((await store.getSessionConfig(sessionId))?.groupConfig?.nextSpeakerCardId).toBeNull()
  })

  it('非法发言人类型不会清除原指定', async () => {
    await call('POST', 'group/next-speaker', { cardId: 'speaker' })
    expect((await call('POST', 'group/next-speaker', { cardId: 42 })).status).toBe(400)
    expect((await store.getSessionConfig(sessionId))?.groupConfig?.nextSpeakerCardId).toBe('speaker')
  })

  async function makeCard(name: string) {
    const raw = Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: { name, description: '', personality: '', scenario: '', first_mes: 'Hi', mes_example: '' },
    }))
    return store.importCardBuffer(raw, `${name}.json`)
  }

  it.each([
    { method: 'PATCH', resource: 'auto-recall', body: { autoRecallTopK: 9 } },
    { method: 'PATCH', resource: 'authors-note', body: { content: '竞态写入' } },
    { method: 'PATCH', resource: 'context-budget', body: { maxContextTokens: 4096 } },
    { method: 'PUT', resource: 'group', body: { enabled: true } },
    { method: 'POST', resource: 'group/next-speaker', body: { cardId: 'speaker' } },
    { method: 'PATCH', resource: 'settings', body: { autoCandidates: true } },
  ])('$method $resource 读取请求体期间卸载会话后返回 404 且不写入配置', async ({ method, resource, body }) => {
    const url = new URL(`http://localhost/api/tavern/sessions/${sessionId}/${resource}`)
    const data = Buffer.from(JSON.stringify(body))
    const req = new IncomingMessage(new Socket())
    req.method = method
    req.url = url.pathname
    req.headers = { 'content-type': 'application/json', 'content-length': String(data.length) }
    const res = new ServerResponse(req)
    const end = vi.spyOn(res, 'end').mockReturnValue(res)
    const session = ctx.sessions.get(sessionId)!
    const appendSpy = vi.spyOn(session, 'append')
    let mounted = true
    vi.spyOn(ctx.sessions, 'get').mockImplementation(id => (mounted && id === sessionId ? session : undefined))
    const pending = handleSessionRoutes({
      ctx, assetStore: store, config: ConfigSchema({}), req, res, method, url, segs: pathSegments(url.pathname),
    })
    await Promise.resolve()
    mounted = false
    req.push(data)
    req.push(null)
    const handled = await pending
    const raw: unknown = end.mock.calls[0]?.[0]
    expect(handled).toBe(true)
    expect(res.statusCode).toBe(404)
    expect(typeof raw === 'string' ? JSON.parse(raw) : undefined).toEqual({ error: 'SESSION_NOT_FOUND' })
    expect(await store.getSessionConfig(sessionId)).toBeNull()
    expect(appendSpy).not.toHaveBeenCalled()
  })

  it('POST scripts/:id/cursor 读取请求体期间卸载会话后返回 404 且不更新游标', async () => {
    const script = await store.importScript({ title: '剧本', rawText: '第一幕\n\n第二幕' })
    const url = new URL(`http://localhost/api/tavern/sessions/${sessionId}/scripts/${script.id}/cursor`)
    const data = Buffer.from(JSON.stringify({ cursorIndex: 0 }))
    const req = new IncomingMessage(new Socket())
    req.method = 'POST'
    req.url = url.pathname
    req.headers = { 'content-type': 'application/json', 'content-length': String(data.length) }
    const res = new ServerResponse(req)
    const end = vi.spyOn(res, 'end').mockReturnValue(res)
    const setCursor = vi.spyOn(store, 'setSessionScriptCursor')
    const session = ctx.sessions.get(sessionId)!
    let mounted = true
    vi.spyOn(ctx.sessions, 'get').mockImplementation(id => (mounted && id === sessionId ? session : undefined))
    const pending = handleSessionRoutes({
      ctx, assetStore: store, config: ConfigSchema({}), req, res, method: 'POST', url, segs: pathSegments(url.pathname),
    })
    await Promise.resolve()
    mounted = false
    req.push(data)
    req.push(null)
    const handled = await pending
    const raw: unknown = end.mock.calls[0]?.[0]
    expect(handled).toBe(true)
    expect(res.statusCode).toBe(404)
    expect(typeof raw === 'string' ? JSON.parse(raw) : undefined).toEqual({ error: 'SESSION_NOT_FOUND' })
    expect(setCursor).not.toHaveBeenCalled()
  })

  it('更新群聊配置时若角色卡读取失败则不落盘半成品配置', async () => {
    const okCard = await makeCard('iris')
    const getCardSpy = vi.spyOn(store, 'getCard').mockImplementation(async (id) => {
      if (id === 'card-eio') throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      return okCard
    })
    await expect(
      call('PUT', 'group', { enabled: true, memberCardIds: [okCard.cardId, 'card-eio'] }),
    ).rejects.toThrow('EIO')
    expect(getCardSpy).toHaveBeenCalledWith(okCard.cardId)
    expect(getCardSpy).toHaveBeenCalledWith('card-eio')
    expect(await store.getSessionConfig(sessionId)).toBeNull()
  })

  it('更新群聊配置时若角色卡读取期间卸载会话则返回 404 且不写入配置', async () => {
    const okCard = await makeCard('lin')
    const session = ctx.sessions.get(sessionId)!
    let mounted = true
    vi.spyOn(ctx.sessions, 'get').mockImplementation(id => (mounted && id === sessionId ? session : undefined))
    vi.spyOn(store, 'getCard').mockImplementation(async () => {
      mounted = false
      return okCard
    })
    const response = await call('PUT', 'group', { enabled: true, memberCardIds: [okCard.cardId] })
    expect(response).toEqual({ handled: true, status: 404, json: { error: 'SESSION_NOT_FOUND' } })
    expect(await store.getSessionConfig(sessionId)).toBeNull()
  })

  it.each([
    '',
    '   ',
    { provider: '', model: 'm' },
    { provider: '   ', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p', model: '\t\n ' },
  ])('设置后台模型时拒绝空白值 %j 且保留原值', async (backgroundModel) => {
    const initial = await call('PATCH', 'settings', { backgroundModel: { provider: '  p  ', model: '  m  ' } })
    expect(initial.status).toBe(200)
    expect(initial.json).toMatchObject({ settings: { backgroundModel: { provider: 'p', model: 'm' } } })

    const session = ctx.sessions.get(sessionId)!
    const appendSpy = vi.spyOn(session, 'append')
    const rejected = await call('PATCH', 'settings', { backgroundModel })
    expect(rejected.status).toBe(400)
    expect(rejected.json).toMatchObject({ code: 'BAD_REQUEST', error: 'Invalid field(s): backgroundModel' })
    expect(appendSpy).not.toHaveBeenCalled()

    const cleared = await call('PATCH', 'settings', { backgroundModel: null })
    expect(cleared.status).toBe(200)
    expect(cleared.json).toMatchObject({ settings: { backgroundModel: null } })
  })

  it.each(['PATCH', 'PUT', 'POST'])('%s settings 在没有有效识别字段时跳过事件追加并返回当前设置', async (method) => {
    const setup = await call('PATCH', 'settings', { promptMode: 'minimal' })
    expect(setup.status).toBe(200)
    const session = ctx.sessions.get(sessionId)!
    const appendSpy = vi.spyOn(session, 'append')

    for (const payload of [{}, { unknownField: true }]) {
      const response = await call(method, 'settings', payload)
      expect(response.status).toBe(200)
      expect(response.json).toMatchObject({ settings: { promptMode: 'minimal' } })
    }
    expect(appendSpy).not.toHaveBeenCalled()
  })
})
