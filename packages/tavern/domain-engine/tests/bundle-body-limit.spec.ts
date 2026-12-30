/** 通过实际 HTTP 路由验证请求体限额与剧本头像的往返。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { type ClientRequest, type IncomingMessage, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { createPlaceholderAvatarPng, exportCardToPng } from '@deepseek-ai/dsh-tavern-asset-library/card-exporter'
import { MAX_CARD_AVATAR_BYTES, MAX_CARD_JSON_BYTES } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { zipSync } from 'fflate'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { registerTavernHttpRoutes } from '../src/http-routes.ts'
import {
  MAX_TAVERN_BACKUP_BODY_BYTES,
  MAX_TAVERN_BODY_BYTES,
  MAX_TAVERN_CARD_ENVELOPE_BYTES,
  MAX_TAVERN_CARD_FILE_BYTES,
} from '../src/routes/shared.ts'
import type { TavernLibraryBackup, TavernScenarioBundle } from '../src/scenario-bundle.ts'

const MIB = 1024 * 1024
const SCENARIO_IMPORTS = ['/scenarios/import', '/scenarios/import-bundle'] as const

/** 在 IEND 前插入带 CRC 的私有辅助块，保留原始像素和角色卡文本块。 */
function paddedPng(png: Buffer, size: number): Buffer {
  const chunk = Buffer.alloc(size - png.length)
  chunk.writeUInt32BE(chunk.length - 12)
  chunk.write('dsHv', 4, 'ascii')
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)])
}

interface Reply {
  status: number
  bytes: Buffer
  json(): Record<string, unknown>
}

async function boot(beforeRoute?: (req: IncomingMessage) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-bundle-body-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(TavernAssetLibrary, { dataDir: join(dir, 'assets') })
  const store = ctx.tavernAssets.store
  ctx.provide('connection', {
    admit: (req: IncomingMessage) => {
      beforeRoute?.(req)
      return { peer: { principal: { kind: 'owner' } } }
    },
  })
  ctx.provide('workspaceRegistry', {
    list: () => [],
    get: () => undefined,
    create: async (path: string, title: string) => ({ id: WorkspaceId('imported'), path, title }),
  })
  ctx.effect(() => registerTavernHttpRoutes(ctx, store, DEFAULT_TAVERN_CONFIG))
  const base = ctx.webServer.getOrigin() + '/api/tavern'
  type RequestBody = string | Buffer | ((req: ClientRequest) => void)
  const call = (path: string, body?: RequestBody, headers: Record<string, string> = {}): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const method = body === undefined ? 'GET' : 'POST'
      const req = request(base + path, { method, agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          if (!req.writableEnded) req.destroy()
          const bytes = Buffer.concat(chunks)
          resolve({ status: res.statusCode ?? 0, bytes, json: () => JSON.parse(bytes.toString()) as Record<string, unknown> })
        })
      })
      req.on('error', reject)
      if (typeof body === 'function') {
        req.setTimeout(5_000, () => req.destroy(new Error('超限后未及时收到 HTTP 响应')))
        body(req)
      } else {
        req.end(body)
      }
    })
  return { store, call }
}

/** 按写入背压发送到超限一个字节，不发结束块，要求服务端在流结束前响应。 */
function streamOverLimit(limit: number) {
  return (req: ClientRequest) => {
    const chunk = Buffer.alloc(256 * 1024, 32)
    let remaining = limit + 1
    const write = () => {
      while (remaining > 0 && !req.destroyed) {
        const part = chunk.subarray(0, remaining)
        remaining -= part.length
        if (!req.write(part)) {
          req.once('drain', write)
          return
        }
      }
    }
    write()
  }
}

function expectTooLarge(response: Reply, limit: number) {
  expect(response.status).toBe(413)
  const body = response.json()
  expect(body['code']).toBe('PAYLOAD_TOO_LARGE')
  expect(body['error']).toContain(String(limit))
}

describe('酒馆 HTTP 导入容量', () => {
  it.each([
    ['/cards', 15 * MIB],
    ['/scenarios', 15 * MIB],
    ['/scenarios/import', 32 * MIB],
    ['/scenarios/import-bundle', 32 * MIB],
    ['/library/import', MAX_TAVERN_BACKUP_BODY_BYTES],
  ] as const)('%s 在声明长度超过上限一个字节时直接返回 413', async (path, limit) => {
    const { call } = await boot()
    expectTooLarge(await call(path, '', { 'content-length': String(limit + 1) }), limit)
  })

  it.each([
    ['/cards', 15 * MIB],
    ['/scenarios/import', 32 * MIB],
    ['/scenarios/import-bundle', 32 * MIB],
  ] as const)('%s 未声明长度的请求超过上限时，在流结束前返回 413', async (path, limit) => {
    let chunkedWithoutLength = false
    const { call } = await boot((req) => {
      chunkedWithoutLength = req.headers['transfer-encoding'] === 'chunked' && req.headers['content-length'] === undefined
    })
    const response = await call(path, streamOverLimit(limit))
    expect(chunkedWithoutLength).toBe(true)
    expectTooLarge(response, limit)
  })

  it.each([
    ['/cards', 15 * MIB],
    ['/scenarios/import', 32 * MIB],
  ] as const)('%s 声明长度偏小时仍按实际流量拒绝超限请求', async (path, limit) => {
    // Node 按报文头分帧。模拟上游解帧后保留了错误的小长度，避免发送冲突的 HTTP 报文头。
    const { call } = await boot((req) => {
      delete req.headers['transfer-encoding']
      req.headers['content-length'] = '2'
    })
    expectTooLarge(await call(path, streamOverLimit(limit)), limit)
  })

  it('普通路由按 UTF-8 字节数限制分块请求，包含多字节字符时仍只允许 15 MiB', async () => {
    const { call } = await boot()
    const json = '{"name":"角色"}'
    const exact = json + ' '.repeat(15 * MIB - Buffer.byteLength(json))
    expect(Buffer.byteLength(exact)).toBe(15 * MIB)
    const headers = { 'transfer-encoding': 'chunked' }
    expect((await call('/cards', exact, headers)).status).toBe(200)
    expectTooLarge(await call('/cards', exact + ' ', headers), 15 * MIB)
  })

  it('普通卡片即使带文件名或分块上传也不能使用二进制卡片的额外容量', async () => {
    const { call, store } = await boot()
    const payload = JSON.stringify({ filename: 'card.json', card: { name: '旅人' }, extra: 'x'.repeat(15 * MIB) })
    const headers = { 'transfer-encoding': 'chunked' }
    expectTooLarge(await call('/cards/import', payload, headers), 15 * MIB)
    expect(await store.listCards()).toHaveLength(0)
  })

  it('原始角色卡文件和 Base64 包装各自严格限制上传大小', async () => {
    const { call } = await boot()
    const binary = await call('/cards/import', '', {
      'content-type': 'application/octet-stream', 'content-length': String(MAX_TAVERN_CARD_FILE_BYTES + 1),
    })
    expectTooLarge(binary, MAX_TAVERN_CARD_FILE_BYTES)
    const encoded = await call('/cards/import', '', { 'content-length': String(MAX_TAVERN_CARD_ENVELOPE_BYTES + 1) })
    expectTooLarge(encoded, MAX_TAVERN_CARD_ENVELOPE_BYTES)
  })

  it('客户端上传未压缩 CHARX 时允许 16 MiB 卡片元数据和 12 MiB 头像共存', async () => {
    const { call, store } = await boot()
    const png = paddedPng(createPlaceholderAvatarPng(), MAX_CARD_AVATAR_BYTES)
    const metadata = Buffer.alloc(MAX_CARD_JSON_BYTES, 32)
    metadata.write('{"name":"归客"}')
    const file = Buffer.from(zipSync({ 'card.json': metadata, 'icon.png': png }, { level: 0 }))
    expect(file.length).toBeGreaterThan(MAX_CARD_JSON_BYTES + MAX_CARD_AVATAR_BYTES)
    const result = await call('/cards/import?filename=traveller.charx', file, { 'content-type': 'application/octet-stream' })
    expect(result.status).toBe(200)
    const card = result.json()['card'] as { cardId: string; name: string }
    expect(card.name).toBe('归客')
    const avatar = await store.getCardAvatar(card.cardId)
    expect(avatar !== null && png.equals(avatar)).toBe(true)
  })

  it.each(SCENARIO_IMPORTS)('%s 可导入带完整 12 MiB PNG 头像的剧本包，无损还原 Base64 角色卡', async (path) => {
    const { call, store } = await boot()
    const seed = await store.importCardBuffer(Buffer.from('{"name":"旅人","first_mes":"你好"}'), 'seed.json')
    const png = paddedPng(exportCardToPng(seed), 12 * MIB)
    const envelope = JSON.stringify({ filename: 'traveller.png', base64: png.toString('base64') })
    expect(Buffer.byteLength(envelope)).toBeGreaterThan(MAX_TAVERN_BODY_BYTES)
    const created = await call('/cards/import', envelope)
    expect(created.status).toBe(200)
    const card = created.json()['card'] as { cardId: string }
    await store.upsertScenario({
      workspaceId: 'source', title: '旅途', synopsis: '归来', directory: store.rootDir, defaultCardId: card.cardId,
    })
    const exported = await call('/scenarios/source/export')
    expect(exported.status).toBe(200)
    const bundle = exported.json()['bundle'] as TavernScenarioBundle
    const payload = JSON.stringify(bundle)
    expect(Buffer.byteLength(payload)).toBeGreaterThan(MAX_TAVERN_BODY_BYTES)
    const exact = Buffer.alloc(32 * MIB, 32)
    expect(exact.write(payload)).toBe(Buffer.byteLength(payload))
    const restored = await call(path, exact)
    expect(restored.status).toBe(201)
    const scenario = restored.json()['scenario'] as { defaultCardId: string; synopsis: string }
    expect(scenario.synopsis).toBe('归来')
    expect(scenario.defaultCardId).not.toBe(card.cardId)
    const avatar = await call(`/cards/${scenario.defaultCardId}/avatar`)
    expect(avatar.status).toBe(200)
    expect(avatar.bytes.equals(png)).toBe(true)
  })

  it.each(SCENARIO_IMPORTS)('%s 拒绝解码后超过 12 MiB 的头像，且不创建资产', async (path) => {
    const { call, store } = await boot()
    const seed = await store.importCardBuffer(Buffer.from('{"name":"旅人"}'), 'seed.json')
    const png = paddedPng(createPlaceholderAvatarPng(), 12 * MIB + 1)
    const payload = JSON.stringify({
      schemaVersion: 1, exportedAt: Date.now(), scenario: { title: '旅途', synopsis: '' },
      card: { name: seed.name, data: seed.data, avatarBase64: png.toString('base64') },
      worldBooks: [], regexRules: [], writingSkills: [],
    })
    const result = await call(path, payload)
    expect(result.status).toBe(400)
    const body = result.json()
    expect(body['code']).toBe('BAD_REQUEST')
    expect(body['error']).toContain(String(MAX_CARD_AVATAR_BYTES))
    expect(await store.listScenarios()).toHaveLength(0)
    expect(await store.listCards()).toHaveLength(1)
  })

  it('超过 15 MiB 的全局备份在 64 MiB 边界上可完整导入', async () => {
    const { call, store } = await boot()
    const message = 'x'.repeat(16 * MIB)
    const source = await store.upsertQuickReply({ label: '场景', message })
    const exported = await call('/library/export')
    expect(exported.status).toBe(200)
    const backup = exported.json()['backup'] as TavernLibraryBackup
    const payload = JSON.stringify(backup)
    expect(Buffer.byteLength(payload)).toBeGreaterThan(MAX_TAVERN_BODY_BYTES)
    await store.deleteQuickReply(source.id)
    const exact = Buffer.alloc(64 * MIB, 32)
    expect(exact.write(payload)).toBe(Buffer.byteLength(payload))
    const restored = await call('/library/import', exact)
    expect(restored.status).toBe(200)
    expect(restored.json()).toMatchObject({ quickReplies: 1 })
    const [reply] = await store.listQuickReplies()
    expect(reply?.message === message).toBe(true)
  })
})
