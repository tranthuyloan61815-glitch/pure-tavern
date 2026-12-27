import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { handleSessionRoutes } from '../src/routes/sessions.ts'
import type { TavernRouteContext } from '../src/routes/shared.ts'

async function callRoute(opts: {
  session: Session
  store: TavernAssetStore
  method: string
  path: string
  body?: unknown
}): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = new URL(`http://localhost${opts.path}`)
  const segs = url.pathname.slice('/api/tavern'.length).replace(/^\/+|\/+$/gu, '').split('/')
  const rawBody = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : Buffer.alloc(0)
  const req = {
    method: opts.method,
    url: opts.path,
    headers: { 'content-type': 'application/json', 'content-length': String(rawBody.length) },
    [Symbol.asyncIterator]: async function* () {
      if (rawBody.length > 0) yield rawBody
    },
  } as never
  let status = 200
  let out = ''
  const res = {
    set statusCode(code: number) { status = code },
    get statusCode() { return status },
    setHeader: () => undefined,
    end: (chunk?: string) => { out = chunk ?? '' },
  } as never
  const ctx = {
    sessions: { get: (id: SessionId) => (id === opts.session.id ? opts.session : undefined) },
    get: () => undefined,
  }
  const route: TavernRouteContext = {
    ctx: ctx as never,
    assetStore: opts.store,
    config: ConfigSchema({}),
    req,
    res,
    method: opts.method,
    url,
    segs,
  }
  const handled = await handleSessionRoutes(route)
  expect(handled).toBe(true)
  return { status, json: JSON.parse(out) as Record<string, unknown> }
}

describe('Session bookmarks & swipe diff routes (N6)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n6-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('creates, lists, and deletes named story bookmarks', async () => {
    const session = Session.create(SessionId('sess-n6-bm'))
    const created = await callRoute({
      session,
      store,
      method: 'POST',
      path: `/api/tavern/sessions/${session.id}/bookmarks`,
      body: { name: '城门夜谈存档', note: '选择分支前', floorNo: 8, targetSeq: 12, swipeIndex: 1 },
    })
    expect(created.status).toBe(200)
    const bm = created.json['bookmark'] as { id: string; name: string; floorNo: number }
    expect(bm.name).toBe('城门夜谈存档')
    expect(bm.floorNo).toBe(8)

    const listed = await callRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/bookmarks`,
    })
    expect(listed.status).toBe(200)
    expect((listed.json['bookmarks'] as unknown[]).length).toBe(1)

    const deleted = await callRoute({
      session,
      store,
      method: 'DELETE',
      path: `/api/tavern/sessions/${session.id}/bookmarks/${bm.id}`,
    })
    expect(deleted.status).toBe(200)
    expect(deleted.json['deleted']).toBe(true)
  })

  it('computes swipe diffs between assistant variants and validates missing variants', async () => {
    const session = Session.create(SessionId('sess-n6-diff'))
    const a0 = createAssistantMessage({
      content: [{ type: 'text', text: '雨夜悄然降临。灯火摇曳不定。' }],
      source: { provider: 'm', model: 'm' },
    })
    const ev0 = session.append('assistant/message', { turn: 1, step: 0, message: a0, stream: [] }, { surfaceOp: 'append' })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: '雨夜悄然降临。雷声滚过屋檐。' }],
      source: { provider: 'm', model: 'm' },
    })
    session.append('tavern/swipe-added', {
      targetSeq: SessionSeq(ev0.seq),
      swipeIndex: 1,
      turn: 1,
      step: 0,
      message: a1,
      activate: true,
    })

    const diffRes = await callRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/swipes/${String(ev0.seq)}/diff?a=0&b=1`,
    })
    expect(diffRes.status).toBe(200)
    expect(diffRes.json['swipeCount']).toBe(2)
    const diff = diffRes.json['diff'] as { segments: Array<{ kind: string; text: string }>; similarity: number }
    expect(diff.segments.some(s => s.kind === 'equal' && s.text.includes('雨夜悄然降临'))).toBe(true)
    expect(diff.segments.some(s => s.kind === 'removed' && s.text.includes('灯火'))).toBe(true)
    expect(diff.segments.some(s => s.kind === 'added' && s.text.includes('雷声'))).toBe(true)
    expect(diff.similarity).toBeGreaterThan(0)
    expect(diff.similarity).toBeLessThan(1)

    const badVariant = await callRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/swipes/${String(ev0.seq)}/diff?a=0&b=5`,
    })
    expect(badVariant.status).toBe(400)
  })

  it('computes swipe diffs across multi-greeting tavern/card-bound greetings before swiping', async () => {
    const session = Session.create(SessionId('sess-n6-greeting-diff'))
    session.append('tavern/card-bound', {
      cardId: 'card-g',
      cardName: 'Lin',
      greetings: ['雨夜推门进来吧。', '雨夜钟声响起，请进。'],
      initialGreetingIndex: 0,
    })
    const g0 = createAssistantMessage({
      content: [{ type: 'text', text: '雨夜推门进来吧。' }],
      source: { provider: 'tavern', model: 'greeting' },
    })
    const greetingEv = session.append('tavern/greeting', {
      cardId: 'card-g',
      cardName: 'Lin',
      greetingIndex: 0,
      greetingTotal: 2,
      message: g0,
    }, { surfaceOp: 'append' })

    const diffRes = await callRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/swipes/${String(greetingEv.seq)}/diff?a=0&b=1`,
    })
    expect(diffRes.status).toBe(200)
    expect(diffRes.json['swipeCount']).toBe(2)
    const diff = diffRes.json['diff'] as { segments: Array<{ kind: string; text: string }> }
    expect(diff.segments.some(s => s.kind === 'added' && s.text.includes('钟声响起'))).toBe(true)
  })
})
