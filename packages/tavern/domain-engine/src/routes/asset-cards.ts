/** 角色卡的创建、导入、编辑与导出路由。 */

import {
  buildCardV2Json,
  buildCardV3Json,
  exportCardToPng,
  sanitizeCardFilename,
} from '@deepseek-ai/dsh-tavern-asset-library/card-exporter'
import { isPngBuffer } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import {
  asOptionalString,
  asOptionalStringArray,
  asString,
  BodyTooLargeError,
  MAX_TAVERN_BODY_BYTES,
  MAX_TAVERN_CARD_ENVELOPE_BYTES,
  MAX_TAVERN_CARD_FILE_BYTES,
  parseJsonObject,
  readBoundedBody,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

/**
 * 校验角色卡内嵌与独立世界书的条目，避免宽松的导入归一化掩盖请求错误。
 * @param v - 请求中的条目字段。
 * @returns 全部元素均为对象时返回原数组，否则返回 undefined。
 */
export function asOptionalWorldEntries(v: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.every(item => item !== null && typeof item === 'object' && !Array.isArray(item)) ? v : undefined
}

/** 大请求若已收到完整的普通 JSON 对象，无需再等待声明的剩余字节。 */
async function cardImportLimit(req: TavernRouteContext['req'], binary: boolean): Promise<number> {
  const limit = binary ? MAX_TAVERN_CARD_FILE_BYTES : MAX_TAVERN_CARD_ENVELOPE_BYTES
  const declared = Number(req.headers['content-length'])
  if (!(declared > MAX_TAVERN_BODY_BYTES && declared <= limit)) return limit
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    req.unshift(chunk)
    const prefix = Buffer.isBuffer(chunk) ? chunk.toString('utf8').trim() : String(chunk).trim()
    if (!prefix.startsWith('{')) break
    if (binary) return MAX_TAVERN_BODY_BYTES
    if (!prefix.endsWith('}')) break
    let value: Record<string, unknown>
    try {
      value = JSON.parse(prefix) as Record<string, unknown>
    } catch {
      // 首块可能只到某个嵌套对象的末尾，完整请求仍由下游校验。
      break
    }
    if (typeof value['base64'] !== 'string') return MAX_TAVERN_BODY_BYTES
    break
  }
  return limit
}

/** 解开文件、Base64 文件或 JSON 角色卡，并按原始请求和解码文件分别检查大小。 */
async function importCard(route: TavernRouteContext): Promise<void> {
  const { assetStore, req, res, url } = route
  const ct = (req.headers['content-type'] ?? '').toLowerCase()
  const binary = ct.includes('application/octet-stream') || ct.includes('image/png')
  let raw: Buffer
  try {
    raw = await readBoundedBody(req, await cardImportLimit(req, binary))
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: error.message })
    else sendJson(res, 400, { error: 'INVALID_BODY' })
    return
  }
  const body = binary ? undefined : parseJsonObject(raw, res)
  if (body === null) return
  const encoded = body?.['base64']
  let buf = raw
  if (typeof encoded === 'string' && encoded.trim() !== '') {
    buf = Buffer.from(encoded.replace(/^data:[^;]+;base64,/iu, ''), 'base64')
  } else if (body !== undefined) {
    const card = body['card']
    buf = Buffer.from(JSON.stringify(typeof card === 'object' ? card : body))
  }
  if (raw.length > MAX_TAVERN_BODY_BYTES || buf.length > MAX_TAVERN_BODY_BYTES) {
    const file = isPngBuffer(buf) || buf.includes('PK\x03\x04')
    if (!file || buf.length > MAX_TAVERN_CARD_FILE_BYTES) {
      const error = new BodyTooLargeError(file ? MAX_TAVERN_CARD_FILE_BYTES : MAX_TAVERN_BODY_BYTES)
      sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: error.message })
      return
    }
  }
  const filename = binary ? url.searchParams.get('filename') ?? 'character.png' : asString(body?.['filename'], 'character.json')
  const card = await assetStore.importCardBuffer(buf, filename, asOptionalString(body?.['cardId']))
  sendJson(res, 200, { card })
}

/**
 * 处理角色卡资源下的请求。
 * @param route - 请求上下文。
 * @returns 是否已处理该请求。
 */
export async function handleAssetCardRoutes(route: TavernRouteContext): Promise<boolean> {
  const { assetStore, req, res, method, url, segs } = route
  if (segs[0] !== 'cards') return false
  const seg1 = segs[1] ?? ''
  const seg2 = segs[2] ?? ''

  if (method === 'GET' && segs.length === 1) {
    sendJson(res, 200, { cards: await assetStore.listCards() })
    return true
  }
  if (method === 'GET' && segs.length === 2) {
    const card = await assetStore.getCard(seg1)
    if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return true }
    sendJson(res, 200, { card })
    return true
  }
  if (method === 'POST' && segs.length === 1) {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const name = asOptionalString(body['name'])?.trim()
    if (name === undefined || name === '') {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'name required' })
      return true
    }
    const greetings = asOptionalStringArray(body['greetings'])?.filter(g => g.trim() !== '') ?? []
    const firstMes = greetings[0] ?? asString(body['first_mes'], '')
    const altGreetings = greetings.length > 1 ? greetings.slice(1) : []
    const v2Payload = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name,
        description: asString(body['description'], ''),
        personality: asString(body['personality'], ''),
        scenario: asString(body['scenario'], ''),
        first_mes: firstMes,
        mes_example: asString(body['mes_example'], ''),
        creator_notes: asString(body['creator_notes'], ''),
        system_prompt: asString(body['system_prompt'], ''),
        post_history_instructions: asString(body['post_history_instructions'], ''),
        alternate_greetings: altGreetings,
        tags: asOptionalStringArray(body['tags']) ?? [],
        creator: asString(body['creator'], ''),
        character_version: '1.0',
        extensions: {},
      },
    }
    const card = await assetStore.importCardBuffer(
      Buffer.from(JSON.stringify(v2Payload), 'utf8'),
      `${name}.json`,
    )
    sendJson(res, 200, { card })
    return true
  }
  if (method === 'GET' && segs.length === 3 && seg2 === 'avatar') {
    const png = await assetStore.getCardAvatar(seg1)
    if (png === null) { res.statusCode = 404; res.end(); return true }
    res.statusCode = 200
    res.setHeader('content-type', 'image/png')
    res.setHeader('cache-control', 'private, max-age=300')
    res.end(png)
    return true
  }
  if (method === 'POST' && segs.length === 3 && seg2 === 'avatar') {
    let raw: Buffer
    try { raw = await readBoundedBody(req) }
    catch (err: unknown) {
      /* v8 ignore start -- the bounded reader raises only its cap error */
      if (err instanceof BodyTooLargeError) { sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message }); return true }
      sendJson(res, 400, { error: 'INVALID_BODY' }); return true
      /* v8 ignore stop */
    }
    if (raw.byteLength === 0) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Empty avatar image' })
      return true
    }
    if (!isPngBuffer(raw)) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Avatar must be a PNG image (JPEG/WebP are converted in the browser)' })
      return true
    }
    const card = await assetStore.setCardAvatar(seg1, raw)
    if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return true }
    sendJson(res, 200, { card })
    return true
  }
  if (method === 'GET' && segs.length === 3 && seg2 === 'export') {
    const card = await assetStore.getCard(seg1)
    if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return true }
    const format = (url.searchParams.get('format') ?? 'json').toLowerCase()
    if (format === 'png') {
      const avatarBytes = await assetStore.getCardAvatar(seg1)
      const pngBuf = exportCardToPng(card, avatarBytes !== null ? Buffer.from(avatarBytes) : null)
      const filename = sanitizeCardFilename(card.name || card.cardId, 'png')
      const asciiFallback = filename.replace(/[^\x20-\x7e]+/gu, '_').replace(/["\\]/gu, '_') || 'character.png'
      res.statusCode = 200
      res.setHeader('content-type', 'image/png')
      res.setHeader(
        'content-disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      )
      res.end(pngBuf)
      return true
    }
    const spec = (url.searchParams.get('spec') ?? 'v2').toLowerCase()
    const exported = spec === 'v3' ? buildCardV3Json(card) : buildCardV2Json(card)
    sendJson(res, 200, {
      filename: `${card.name.replace(/[^\p{L}\p{N}_-]+/gu, '_') || card.cardId}.card.json`,
      card: exported,
    })
    return true
  }
  if (method === 'PUT' && segs.length === 3 && seg2 === 'embedded-book') {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const entries = asOptionalWorldEntries(body['entries'])
    if (entries === undefined) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): entries' })
      return true
    }
    const updated = await assetStore.updateCardEmbeddedBook(seg1, entries)
    if (updated === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return true }
    const promoteName = asOptionalString(body['promoteToGlobalBookName'])?.trim()
    const promotedBook = promoteName
      ? await assetStore.upsertWorldBook({
        name: promoteName,
        enabled: true,
        entries: updated.worldInfoEntries,
      })
      : undefined
    sendJson(res, 200, {
      card: updated,
      ...(promotedBook !== undefined ? { promotedBook } : {}),
    })
    return true
  }
  if (method === 'POST' && segs.length === 2 && seg1 === 'import') {
    await importCard(route)
    return true
  }
  if (method === 'DELETE' && segs.length === 2) {
    const deleted = await assetStore.deleteCard(seg1)
    sendJson(res, deleted ? 200 : 404, { deleted })
    return true
  }
  if (method === 'POST' && segs.length === 3 && segs[2] === 'restore') {
    const restored = await assetStore.restoreCardOriginal(seg1)
    if (restored === null) { sendJson(res, 404, { error: 'ORIGINAL_CARD_NOT_FOUND' }); return true }
    sendJson(res, 200, { card: restored })
    return true
  }
  if (method === 'PATCH' && segs.length === 2) {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const rejected = rejectedFields(body, [
      { name: 'name', read: asOptionalString },
      { name: 'creator', read: asOptionalString },
      { name: 'tags', read: asOptionalStringArray },
      { name: 'greetings', read: asOptionalStringArray },
      { name: 'description', read: asOptionalString },
      { name: 'personality', read: asOptionalString },
      { name: 'scenario', read: asOptionalString },
      { name: 'system_prompt', read: asOptionalString },
      { name: 'post_history_instructions', read: asOptionalString },
      { name: 'mes_example', read: asOptionalString },
      { name: 'creator_notes', read: asOptionalString },
    ])
    if (rejected.length > 0) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
      return true
    }
    const tags = asOptionalStringArray(body['tags'])
    const greetings = asOptionalStringArray(body['greetings'])?.filter(g => g.trim() !== '')
    if (Array.isArray(body['greetings']) && (greetings === undefined || greetings.length === 0)) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'greetings must contain at least one non-blank opening' })
      return true
    }
    const card = await assetStore.updateCard(seg1, {
      ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
      ...(typeof body['creator'] === 'string' ? { creator: body['creator'] } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(greetings !== undefined ? { greetings } : {}),
      ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
      ...(typeof body['personality'] === 'string' ? { personality: body['personality'] } : {}),
      ...(typeof body['scenario'] === 'string' ? { scenario: body['scenario'] } : {}),
      ...(typeof body['system_prompt'] === 'string' ? { system_prompt: body['system_prompt'] } : {}),
      ...(typeof body['post_history_instructions'] === 'string' ? { post_history_instructions: body['post_history_instructions'] } : {}),
      ...(typeof body['mes_example'] === 'string' ? { mes_example: body['mes_example'] } : {}),
      ...(typeof body['creator_notes'] === 'string' ? { creator_notes: body['creator_notes'] } : {}),
    })
    if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return true }
    sendJson(res, 200, { card })
    return true
  }

  return false
}
