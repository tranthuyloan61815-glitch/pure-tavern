import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseCharacterCardBuffer } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import { ConfigSchema } from '../src/config.ts'
import { handleAssetRoutes } from '../src/routes/assets.ts'
import type { TavernRouteContext } from '../src/routes/shared.ts'

async function callAssetRoute(opts: {
  store: TavernAssetStore
  method: string
  path: string
  body?: unknown
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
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
  const headers: Record<string, string> = {}
  let out: Buffer = Buffer.alloc(0)
  const res = {
    set statusCode(code: number) { status = code },
    get statusCode() { return status },
    setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v },
    end: (chunk?: string | Uint8Array) => {
      if (chunk === undefined) out = Buffer.alloc(0)
      else out = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    },
  } as never
  const route: TavernRouteContext = {
    ctx: {} as never,
    assetStore: opts.store,
    config: ConfigSchema({}),
    req,
    res,
    method: opts.method,
    url,
    segs,
  }
  const handled = await handleAssetRoutes(route)
  expect(handled).toBe(true)
  return { status, headers, body: out }
}

describe('Character Card V2/V3 PNG export & embedded-book routes (N5)', () => {
  let dir = ''
  let store: TavernAssetStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-n5-'))
    store = new TavernAssetStore(dir)
    await store.ensureReady()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('edits embedded character_book, promotes to global book, and exports lossless PNG round-trip', async () => {
    const created = await callAssetRoute({
      store,
      method: 'POST',
      path: '/api/tavern/cards',
      body: {
        name: 'Vesper',
        description: 'Clockmaker of the silver spire.',
        personality: 'Precise and wry.',
        greetings: ['Tick-tock, traveler.', 'Another late arrival?'],
        tags: ['steampunk', 'mystery'],
      },
    })
    expect(created.status).toBe(200)
    const cardId = (JSON.parse(created.body.toString('utf8')) as { card: { cardId: string } }).card.cardId

    const bookRes = await callAssetRoute({
      store,
      method: 'PUT',
      path: `/api/tavern/cards/${cardId}/embedded-book`,
      body: {
        entries: [
          { comment: 'Clocktower Lore', keys: ['clocktower', 'spire'], content: 'The spire chimes thirteen times at midnight.', enabled: true },
        ],
        promoteToGlobalBookName: 'Vesper Promoted Lore',
      },
    })
    expect(bookRes.status).toBe(200)
    const bookJson = JSON.parse(bookRes.body.toString('utf8')) as {
      card: { worldInfoEntries: Array<{ comment: string }> }
      promotedBook?: { name: string; entries: unknown[] }
    }
    expect(bookJson.card.worldInfoEntries).toHaveLength(1)
    expect(bookJson.promotedBook?.name).toBe('Vesper Promoted Lore')

    // Export as PNG and verify magic bytes + lossless parseCharacterCardBuffer round-trip
    const pngRes = await callAssetRoute({
      store,
      method: 'GET',
      path: `/api/tavern/cards/${cardId}/export?format=png`,
    })
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers['content-type']).toBe('image/png')
    expect(pngRes.body.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))

    const { card: parsed } = parseCharacterCardBuffer(pngRes.body, 'vesper.png')
    expect(parsed.name).toBe('Vesper')
    expect(parsed.spec).toBe('chara_card_v3')
    expect(parsed.greetings).toEqual(['Tick-tock, traveler.', 'Another late arrival?'])
    expect(parsed.worldInfoEntries).toHaveLength(1)
    expect(parsed.worldInfoEntries[0]?.content).toContain('chimes thirteen times')

    // Export as V3 JSON
    const jsonRes = await callAssetRoute({
      store,
      method: 'GET',
      path: `/api/tavern/cards/${cardId}/export?spec=v3`,
    })
    expect(jsonRes.status).toBe(200)
    const exportedJson = JSON.parse(jsonRes.body.toString('utf8')) as { card: { spec: string } }
    expect(exportedJson.card.spec).toBe('chara_card_v3')
  })
})
