import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { handleActionRoutes } from '../src/routes/actions.ts'
import type { TavernRouteContext } from '../src/routes/shared.ts'

async function callActionRoute(opts: {
  session?: Session
  store: TavernAssetStore
  path: string
  body: unknown
}): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = new URL(`http://localhost${opts.path}`)
  const segs = url.pathname.slice('/api/tavern'.length).replace(/^\/+|\/+$/gu, '').split('/')
  const rawBody = Buffer.from(JSON.stringify(opts.body))
  const req = {
    method: 'POST',
    url: opts.path,
    headers: { 'content-type': 'application/json', 'content-length': String(rawBody.length) },
    [Symbol.asyncIterator]: async function* () { yield rawBody },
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
    sessions: { get: (id: SessionId) => (opts.session?.id === id ? opts.session : undefined) },
    get: () => undefined,
  }
  const route: TavernRouteContext = {
    ctx: ctx as never,
    assetStore: opts.store,
    config: ConfigSchema({}),
    req,
    res,
    method: 'POST',
    url,
    segs,
  }
  const handled = await handleActionRoutes(route)
  expect(handled).toBe(true)
  return { status, json: JSON.parse(out) as Record<string, unknown> }
}

describe('POST /api/tavern/sandbox/eval read-only route (N7)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n7-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('evaluates templates and slash dry-runs against live session state without mutating session events', async () => {
    const session = Session.create(SessionId('sess-n7-ro'))
    session.append('tavern/state-committed', {
      targetSeq: SessionSeq(0),
      variables: { hp: 80, title: 'Knight' },
      summary: 'init',
    })
    const beforeCount = session.snapshotEvents().length

    const displayRes = await callActionRoute({
      session,
      store,
      path: '/api/tavern/sandbox/eval',
      body: {
        sessionId: session.id,
        mode: 'display-template',
        charName: 'Iris',
        userName: 'Alex',
        template: '<b>{{char}}</b> greets {{user}} ({{getvar::title}}, HP={{getvar::hp}})<script>alert(1)</script>',
      },
    })
    expect(displayRes.status).toBe(200)
    const displayResult = displayRes.json['result'] as { finalText: string; sanitizedHtml: string }
    expect(displayResult.finalText).toContain('Iris')
    expect(displayResult.finalText).toContain('Knight')
    expect(displayResult.finalText).toContain('HP=80')
    expect(displayResult.sanitizedHtml).not.toContain('<script')

    const slashRes = await callActionRoute({
      session,
      store,
      path: '/api/tavern/sandbox/eval',
      body: {
        sessionId: session.id,
        mode: 'slash-dry-run',
        template: '/addvar hp=-15',
      },
    })
    expect(slashRes.status).toBe(200)
    const slashResult = slashRes.json['result'] as { nextVars?: Record<string, unknown> }
    expect(slashResult.nextVars?.['hp']).toBe(65)

    // Strictly read-only: event count unchanged!
    expect(session.snapshotEvents().length).toBe(beforeCount)
  })
})
