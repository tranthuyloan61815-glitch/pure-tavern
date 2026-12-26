import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { handleSessionRoutes } from '../src/routes/sessions.ts'
import type { TavernRouteContext } from '../src/routes/shared.ts'

async function callSessionRoute(opts: {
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

describe('MVU timeline & revert routes (N4)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n4-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('lists chronological MVU snapshots and reverts cleanly via immutable commit', async () => {
    const session = Session.create(SessionId('sess-n4-route'))
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Enter the tower' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'You climb the stairs' }], source: { provider: 'm', model: 'm' } })
    session.append('user/message', u1, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 0, message: a1, stream: [] }, { surfaceOp: 'append' })
    const c1 = session.append('tavern/state-committed', {
      targetSeq: SessionSeq(2),
      variables: { hp: 100, gold: 50 },
      summary: 'Initial state',
      changes: [{ kind: 'set', path: '$.hp', after: 100 }],
    })
    const c2 = session.append('tavern/state-committed', {
      targetSeq: SessionSeq(2),
      variables: { hp: 40, gold: 5 },
      summary: 'Trap hit',
      changes: [{ kind: 'change', path: '$.hp', before: 100, after: 40 }],
    })

    const timelineRes = await callSessionRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/mvu/timeline`,
    })
    expect(timelineRes.status).toBe(200)
    const timeline = timelineRes.json['timeline'] as Array<{ seq: number; floorNo: number; variables: Record<string, unknown> }>
    expect(timeline).toHaveLength(2)
    expect(timeline[0]?.seq).toBe(c1.seq)
    expect(timeline[1]?.seq).toBe(c2.seq)

    const badSeq = await callSessionRoute({
      session,
      store,
      method: 'POST',
      path: `/api/tavern/sessions/${session.id}/mvu/revert`,
      body: { seq: 'not-a-number' },
    })
    expect(badSeq.status).toBe(400)

    const missingSeq = await callSessionRoute({
      session,
      store,
      method: 'POST',
      path: `/api/tavern/sessions/${session.id}/mvu/revert`,
      body: { seq: 9999 },
    })
    expect(missingSeq.status).toBe(404)

    const reverted = await callSessionRoute({
      session,
      store,
      method: 'POST',
      path: `/api/tavern/sessions/${session.id}/mvu/revert`,
      body: { seq: c1.seq },
    })
    expect(reverted.status).toBe(200)
    expect(reverted.json['revertedFromSeq']).toBe(c1.seq)
    expect(reverted.json['variables']).toEqual({ hp: 100, gold: 50 })

    // Verify new commit appended (timeline grows to 3, preserving immutable history)
    const afterTimeline = await callSessionRoute({
      session,
      store,
      method: 'GET',
      path: `/api/tavern/sessions/${session.id}/mvu/timeline`,
    })
    expect((afterTimeline.json['timeline'] as unknown[]).length).toBe(3)
  })
})
