/**
 * Asset-specific `/api/tavern/*` sub-routes: character cards, presets, World Info
 * books, regex rules, themes, quick replies, scripts, and the user profile.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/assets
 */

import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import {
  buildCardV2Json,
  buildCardV3Json,
  exportCardToPng,
  sanitizeCardFilename,
} from '@deepseek-ai/dsh-tavern-asset-library/card-exporter'
import { normalizeWorldInfoEntry } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import type {
  TavernPreset,
  TavernProfileAnswer,
  TavernQuickReply,
  TavernReasoningEffort,
  TavernRegexRule,
  TavernWritingSceneType,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { mergeWithBuiltinWritingSkills } from '../writing-skills.ts'
import {
  exportLibraryBackup,
  importLibraryBackup,
} from '../scenario-bundle.ts'
import {
  createBuiltinThemePresets,
  sanitizeTavernCustomCss,
  sanitizeThemeVariables,
} from '../theme-presets.ts'
import {
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalNumberArray,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringOrNull,
  asOptionalStringRecord,
  asString,
  BodyTooLargeError,
  readBoundedBody,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

/** Validate the PNG signature (`avatars/<id>.png` and `GET .../avatar` serve `image/png`). */
function isSupportedAvatarImage(raw: Buffer): boolean {
  return raw.length >= 8 && raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
}

/** Read an optional array of profile answers, rejecting anything else. */
function asOptionalProfileAnswers(v: unknown): readonly TavernProfileAnswer[] | undefined {
  if (!Array.isArray(v)) return undefined
  const items: TavernProfileAnswer[] = []
  for (const raw of v) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const createdAt = asOptionalNumber(item['createdAt'])
    if (typeof item['id'] !== 'string' || typeof item['topic'] !== 'string') return undefined
    if (typeof item['question'] !== 'string' || typeof item['answer'] !== 'string') return undefined
    if (createdAt === undefined) return undefined
    items.push({
      id: item['id'],
      topic: item['topic'],
      question: item['question'],
      answer: item['answer'],
      createdAt,
    })
  }
  return items
}

/**
 * Build the validated subset of a user-profile update body.
 *
 * The whole body used to reach the store, so an arbitrary `rawAnswers` shape was
 * written into durable JSON.
 * @param body - Parsed request body.
 * @returns The fields to apply.
 */
function readUserProfileInput(body: Record<string, unknown>): Parameters<TavernAssetStore['updateUserProfile']>[0] {
  const rawAnswers = asOptionalProfileAnswers(body['rawAnswers'])
  const confirm = asOptionalBoolean(body['confirm'])
  const defaultEnabledNewGames = asOptionalBoolean(body['defaultEnabledNewGames'])
  return {
    ...(rawAnswers !== undefined ? { rawAnswers } : {}),
    ...(typeof body['draftText'] === 'string' ? { draftText: body['draftText'] } : {}),
    ...(typeof body['confirmedText'] === 'string' ? { confirmedText: body['confirmedText'] } : {}),
    ...(defaultEnabledNewGames !== undefined ? { defaultEnabledNewGames } : {}),
    ...(confirm !== undefined ? { confirm } : {}),
  }
}

/**
 * Read an optional array of World Info entries, rejecting anything else.
 *
 * `normalizeWorldInfoEntry` is deliberately tolerant because it normalizes
 * heterogeneous card exports; at a wire boundary a malformed element should be
 * reported rather than coerced into an entry the caller did not send.
 * @param v - Untyped request field.
 * @returns The entries, or `undefined` when the value is not an array of objects.
 */
function asOptionalWorldEntries(v: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.every(item => item !== null && typeof item === 'object' && !Array.isArray(item)) ? v : undefined
}

/** Read an optional array of preset prompt items, rejecting anything else. */
function asOptionalPresetPrompts(v: unknown): TavernPreset['prompts'] | undefined {
  if (!Array.isArray(v)) return undefined
  const items: TavernPreset['prompts'][number][] = []
  for (const raw of v) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const role = item['role']
    if (typeof item['identifier'] !== 'string' || typeof item['name'] !== 'string') return undefined
    if (typeof item['content'] !== 'string' || typeof item['enabled'] !== 'boolean') return undefined
    if (role !== 'system' && role !== 'user' && role !== 'assistant') return undefined
    items.push({
      identifier: item['identifier'],
      name: item['name'],
      role,
      content: item['content'],
      enabled: item['enabled'],
      ...(typeof item['marker'] === 'boolean' ? { marker: item['marker'] } : {}),
      ...(asOptionalNumber(item['injectionPosition']) !== undefined
        ? { injectionPosition: asOptionalNumber(item['injectionPosition']) } : {}),
      ...(asOptionalNumber(item['injectionDepth']) !== undefined
        ? { injectionDepth: asOptionalNumber(item['injectionDepth']) } : {}),
      ...(asOptionalNumber(item['injectionOrder']) !== undefined
        ? { injectionOrder: asOptionalNumber(item['injectionOrder']) } : {}),
      ...(typeof item['forbidOverrides'] === 'boolean' ? { forbidOverrides: item['forbidOverrides'] } : {}),
    })
  }
  return items
}

/**
 * Build the validated subset of a preset upsert body.
 *
 * A request body crosses a wire boundary, so each field is read through a typed
 * reader rather than spread into the store: an unvalidated `prompts` or `sampling`
 * would otherwise reach durable JSON with whatever shape the caller sent. Each
 * read is bound once so the spread carries a narrowed value.
 */
function readPresetInput(body: Record<string, unknown>, name: string): Partial<TavernPreset> & Pick<TavernPreset, 'name'> {
  const isDefault = asOptionalBoolean(body['isDefault'])
  const promptOrder = asOptionalStringArray(body['promptOrder'])
  const wiDepth = asOptionalNumber(body['wiDepth'])
  const wiScanDepth = asOptionalNumber(body['wiScanDepth'])
  const wiRecursive = asOptionalBoolean(body['wiRecursive'])
  const mergeSystemMessages = asOptionalBoolean(body['mergeSystemMessages'])
  const storyOutputToolCall = asOptionalBoolean(body['storyOutputToolCall'])
  const sampling = body['sampling']
  const samplingRecord = sampling !== null && typeof sampling === 'object' && !Array.isArray(sampling)
    ? (sampling as Record<string, unknown>)
    : undefined
  const temperature = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['temperature']) : undefined
  const topP = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['topP']) : undefined
  const maxTokens = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['maxTokens']) : undefined
  const presencePenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['presencePenalty']) : undefined
  const frequencyPenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['frequencyPenalty']) : undefined
  const stop = samplingRecord !== undefined ? asOptionalStringArray(samplingRecord['stop']) : undefined
  const rawEffort = samplingRecord !== undefined ? samplingRecord['reasoningEffort'] : undefined
  const allowedEfforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  const reasoningEffort = typeof rawEffort === 'string' && allowedEfforts.has(rawEffort)
    ? (rawEffort as TavernReasoningEffort)
    : undefined
  const clearReasoningEffort = samplingRecord !== undefined && rawEffort === null
  const prompts = asOptionalPresetPrompts(body['prompts'])
  return {
    name,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
    ...(samplingRecord !== undefined ? {
      sampling: {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(topP !== undefined ? { topP } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(presencePenalty !== undefined ? { presencePenalty } : {}),
        ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
        ...(stop !== undefined ? { stop } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(clearReasoningEffort ? { reasoningEffort: undefined } : {}),
      },
    } : {}),
    ...(promptOrder !== undefined ? { promptOrder } : {}),
    ...(prompts !== undefined ? { prompts } : {}),
    ...(wiDepth !== undefined ? { wiDepth } : {}),
    ...(wiScanDepth !== undefined ? { wiScanDepth } : {}),
    ...(wiRecursive !== undefined ? { wiRecursive } : {}),
    ...(mergeSystemMessages !== undefined ? { mergeSystemMessages } : {}),
    ...(storyOutputToolCall !== undefined ? { storyOutputToolCall } : {}),
  }
}

/** Build the validated subset of a regex-rule upsert body. */
function readRegexRuleInput(
  body: Record<string, unknown>,
  scriptName: string,
  findRegex: string,
): Partial<TavernRegexRule> & Pick<TavernRegexRule, 'scriptName' | 'findRegex'> {
  const trimStrings = asOptionalStringArray(body['trimStrings'])
  const placement = asOptionalNumberArray(body['placement'])
  const disabled = asOptionalBoolean(body['disabled'])
  const markdownOnly = asOptionalBoolean(body['markdownOnly'])
  const promptOnly = asOptionalBoolean(body['promptOnly'])
  const runOnEdit = asOptionalBoolean(body['runOnEdit'])
  const minDepth = asOptionalNumber(body['minDepth'])
  const maxDepth = asOptionalNumber(body['maxDepth'])
  return {
    scriptName,
    findRegex,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(typeof body['replaceString'] === 'string' ? { replaceString: body['replaceString'] } : {}),
    ...(trimStrings !== undefined ? { trimStrings } : {}),
    ...(placement !== undefined ? { placement } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
    ...(markdownOnly !== undefined ? { markdownOnly } : {}),
    ...(promptOnly !== undefined ? { promptOnly } : {}),
    ...(runOnEdit !== undefined ? { runOnEdit } : {}),
    ...(minDepth !== undefined ? { minDepth } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(typeof body['cardId'] === 'string' ? { cardId: body['cardId'] } : {}),
  }
}

/** Build the validated subset of a quick-reply upsert body. */
function readQuickReplyInput(
  body: Record<string, unknown>,
  label: string,
  message: string,
): Partial<TavernQuickReply> & Pick<TavernQuickReply, 'label' | 'message'> {
  const executeOnClick = asOptionalBoolean(body['executeOnClick'])
  const order = asOptionalNumber(body['order'])
  return {
    label,
    message,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(executeOnClick !== undefined ? { executeOnClick } : {}),
    ...(order !== undefined ? { order } : {}),
  }
}

/**
 * Handle authenticated asset and user-profile endpoints beneath `/api/tavern`.
 * @param route - Shared per-request context.
 * @returns `true` when the path matched an asset route, `false` otherwise.
 */
export async function handleAssetRoutes(route: TavernRouteContext): Promise<boolean> {
  const { assetStore, req, res, method, url, segs } = route
  const seg1 = segs[1] ?? ''
  const seg2 = segs[2] ?? ''

  // ---- Character Cards ----
  if (segs[0] === 'cards') {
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
      if (!isSupportedAvatarImage(raw)) {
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
      const ct = (req.headers['content-type'] ?? '').toLowerCase()
      if (ct.includes('application/octet-stream') || ct.includes('image/png')) {
        let raw: Buffer
        try { raw = await readBoundedBody(req) }
        catch (err: unknown) {
          // The body reader raises only its own cap error; a stream fault
          // would surface as a socket error before this handler.
          /* v8 ignore start -- the bounded reader raises only its cap error */
          if (err instanceof BodyTooLargeError) { sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message }); return true }
          sendJson(res, 400, { error: 'INVALID_BODY' }); return true
          /* v8 ignore stop */
        }
        const filename = url.searchParams.get('filename') ?? 'character.png'
        const card = await assetStore.importCardBuffer(raw, filename)
        sendJson(res, 200, { card })
        return true
      }
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      let buf: Uint8Array
      const filename = asString(body['filename'], 'character.json')
      if (typeof body['base64'] === 'string' && body['base64'].trim() !== '') {
        const stripped = body['base64'].replace(/^data:[^;]+;base64,/iu, '')
        buf = Buffer.from(stripped, 'base64')
      } else if (body['card'] !== undefined && typeof body['card'] === 'object') {
        buf = Buffer.from(JSON.stringify(body['card']), 'utf8')
      } else {
        buf = Buffer.from(JSON.stringify(body), 'utf8')
      }
      const card = await assetStore.importCardBuffer(buf, filename, typeof body['cardId'] === 'string' ? body['cardId'] : undefined)
      sendJson(res, 200, { card })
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
  }

  // ---- Presets ----
  if (segs[0] === 'presets') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { presets: await assetStore.listPresets() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name'], 'Custom Preset').trim() || 'Custom Preset'
      const rejected = rejectedFields(body, [
        { name: 'isDefault', read: asOptionalBoolean },
        { name: 'promptOrder', read: asOptionalStringArray },
        { name: 'prompts', read: asOptionalPresetPrompts },
        { name: 'wiScanDepth', read: asOptionalNumber },
        { name: 'wiDepth', read: asOptionalNumber },
        { name: 'wiRecursive', read: asOptionalBoolean },
        { name: 'mergeSystemMessages', read: asOptionalBoolean },
        { name: 'storyOutputToolCall', read: asOptionalBoolean },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const preset = await assetStore.upsertPreset(readPresetInput(body, name))
      sendJson(res, 200, { preset })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deletePreset(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- World Info Books ----
  if (segs[0] === 'worldbooks') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { books: await assetStore.listWorldBooks() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name'], 'World Info Book').trim() || 'World Info Book'
      const enabled = asOptionalBoolean(body['enabled'])
      const rejected = rejectedFields(body, [
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'entries', read: asOptionalWorldEntries },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const book = await assetStore.upsertWorldBook({
        name,
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(Array.isArray(body['entries'])
          ? { entries: body['entries'].map((entry, index) => normalizeWorldInfoEntry(entry, index)) }
          : {}),
      })
      sendJson(res, 200, { book })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteWorldBook(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Regex Scripts ----
  if (segs[0] === 'regex') {
    if (method === 'GET' && segs.length === 1) {
      const cardId = url.searchParams.get('cardId') ?? undefined
      sendJson(res, 200, { rules: await assetStore.listRegexRules(cardId) })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const scriptName = asString(body['scriptName'], 'Regex Rule')
      const findRegex = asString(body['findRegex'])
      if (!findRegex) { sendJson(res, 400, { error: 'findRegex required' }); return true }
      const rejected = rejectedFields(body, [
        { name: 'trimStrings', read: asOptionalStringArray },
        { name: 'placement', read: asOptionalNumberArray },
        { name: 'disabled', read: asOptionalBoolean },
        { name: 'markdownOnly', read: asOptionalBoolean },
        { name: 'promptOnly', read: asOptionalBoolean },
        { name: 'runOnEdit', read: asOptionalBoolean },
        { name: 'minDepth', read: asOptionalNumber },
        { name: 'maxDepth', read: asOptionalNumber },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const rule = await assetStore.upsertRegexRule(readRegexRuleInput(body, scriptName, findRegex))
      sendJson(res, 200, { rule })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteRegexRule(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Themes ----
  if (segs[0] === 'themes') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { themes: await assetStore.listThemes() })
      return true
    }
    if (method === 'GET' && segs.length === 2 && seg1 === 'presets') {
      sendJson(res, 200, { presets: createBuiltinThemePresets() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name'], 'Custom Theme')
      const active = asOptionalBoolean(body['active'])
      const themeVariables = asOptionalStringRecord(body['variables'])
      const themeMode = body['mode'] === 'light' || body['mode'] === 'dark' ? body['mode'] : undefined
      const rejected = rejectedFields(body, [
        { name: 'active', read: asOptionalBoolean },
        { name: 'variables', read: asOptionalStringRecord },
        { name: 'mode', read: v => (v === 'light' || v === 'dark' ? v : undefined) },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const cssResult = typeof body['customCss'] === 'string'
        ? sanitizeTavernCustomCss(body['customCss'])
        : undefined
      let safeVariables: Record<string, string> | undefined
      if (themeVariables !== undefined) {
        const sanitizedCssVars = sanitizeThemeVariables(themeVariables)
        safeVariables = { ...sanitizedCssVars }
        for (const [k, v] of Object.entries(themeVariables)) {
          if (!k.startsWith('--') && !/[;{}<>]|url\s*\(|expression\s*\(|javascript:/iu.test(v)) {
            safeVariables[k] = v.trim().slice(0, 200)
          }
        }
      }
      const theme = await assetStore.upsertTheme({
        name,
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        ...(cssResult !== undefined ? { customCss: cssResult.css } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(themeMode !== undefined ? { mode: themeMode } : {}),
        ...(safeVariables !== undefined ? { variables: safeVariables } : {}),
      })
      sendJson(res, 200, {
        theme,
        ...(cssResult !== undefined && cssResult.blockedPatterns.length > 0
          ? { blockedCssPatterns: cssResult.blockedPatterns }
          : {}),
      })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteTheme(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Quick Replies ----
  if (segs[0] === 'quick-replies') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { quickReplies: await assetStore.listQuickReplies() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const label = asString(body['label'], 'Quick Reply')
      const message = asString(body['message'])
      const rejected = rejectedFields(body, [
        { name: 'executeOnClick', read: asOptionalBoolean },
        { name: 'order', read: asOptionalNumber },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const quickReply = await assetStore.upsertQuickReply(readQuickReplyInput(body, label, message))
      sendJson(res, 200, { quickReply })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteQuickReply(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Scripts ----
  if (segs[0] === 'scripts') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { scripts: await assetStore.listScripts() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const title = asString(body['title'], 'Imported Script')
      const rawText = asString(body['rawText'])
      const script = await assetStore.importScript({
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        title,
        rawText,
        ...(typeof body['boundCardId'] === 'string' ? { boundCardId: body['boundCardId'] } : {}),
      })
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'POST' && segs.length === 3 && seg2 === 'cursor') {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const rejected = rejectedFields(body, [
        { name: 'cursorIndex', read: asOptionalNumber },
        { name: 'boundCardId', read: asOptionalStringOrNull },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const boundCardId = body['boundCardId']
      const script = await assetStore.updateScript(seg1, {
        ...(typeof body['cursorIndex'] === 'number' ? { cursorIndex: body['cursorIndex'] } : {}),
        ...(typeof boundCardId === 'string' ? { boundCardId }
          : boundCardId === null ? { boundCardId: null } : {}),
      })
      if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return true }
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'PATCH' && segs.length === 2) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const title = asOptionalString(body['title'])
      const rawChunks = body['chunks']
      let chunks: Array<{ readonly index: number; readonly title: string; readonly text: string }> | undefined
      if (rawChunks !== undefined) {
        if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunks must be a non-empty array' })
          return true
        }
        chunks = []
        for (let i = 0; i < rawChunks.length; i += 1) {
          const entry: unknown = rawChunks[i]
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid chunk object' })
            return true
          }
          const rec = entry as Record<string, unknown>
          if (typeof rec['text'] !== 'string') {
            sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunk text must be a string' })
            return true
          }
          chunks.push({
            index: i,
            title: typeof rec['title'] === 'string' && rec['title'].trim() !== '' ? rec['title'].trim() : `Part ${String(i + 1)}`,
            text: rec['text'],
          })
        }
      }
      if ((title === undefined || title.trim() === '') && chunks === undefined) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'title or chunks required' })
        return true
      }
      const script = await assetStore.updateScript(seg1, {
        ...(title !== undefined && title.trim() !== '' ? { title } : {}),
        ...(chunks !== undefined ? { chunks } : {}),
      })
      if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return true }
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteScript(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Writing Skills ----
  if (segs[0] === 'writing-skills') {
    if (method === 'GET' && segs.length === 1) {
      const stored = await assetStore.listWritingSkills()
      sendJson(res, 200, { skills: mergeWithBuiltinWritingSkills(stored) })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name']).trim()
      const instructions = asString(body['instructions']).trim()
      if (!name || !instructions) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'name and instructions are required' })
        return true
      }
      const allowedSceneTypes = new Set<string>(['dialogue', 'combat', 'mystery', 'romance', 'atmosphere', 'crisis', 'custom'])
      const readSceneType = (v: unknown): TavernWritingSceneType | undefined =>
        typeof v === 'string' && allowedSceneTypes.has(v) ? (v as TavernWritingSceneType) : undefined
      const rejected = rejectedFields(body, [
        { name: 'id', read: asOptionalString },
        { name: 'sceneType', read: readSceneType },
        { name: 'description', read: asOptionalString },
        { name: 'triggers', read: asOptionalStringArray },
        { name: 'priority', read: asOptionalNumber },
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'scenarioId', read: asOptionalStringOrNull },
        { name: 'isBuiltin', read: asOptionalBoolean },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const sceneType = readSceneType(body['sceneType'])
      const triggers = asOptionalStringArray(body['triggers'])
      const priority = asOptionalNumber(body['priority'])
      const enabled = asOptionalBoolean(body['enabled'])
      const isBuiltin = asOptionalBoolean(body['isBuiltin'])
      const rawScenarioId = body['scenarioId']
      const scenarioId = rawScenarioId === null ? '' : asOptionalString(rawScenarioId)
      const skill = await assetStore.upsertWritingSkill({
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        name,
        instructions,
        ...(sceneType !== undefined ? { sceneType } : {}),
        ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
        ...(triggers !== undefined ? { triggers } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(scenarioId !== undefined ? { scenarioId } : {}),
        ...(isBuiltin !== undefined ? { isBuiltin } : {}),
      })
      sendJson(res, 200, { skill })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteWritingSkill(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- User Profile ----
  if (segs[0] === 'profile') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { profile: await assetStore.getUserProfile() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const rejected = rejectedFields(body, [
        { name: 'rawAnswers', read: asOptionalProfileAnswers },
        { name: 'defaultEnabledNewGames', read: asOptionalBoolean },
        { name: 'confirm', read: asOptionalBoolean },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const profile = await assetStore.updateUserProfile(readUserProfileInput(body))
      sendJson(res, 200, { profile })
      return true
    }
  }

  // ---- Global Library Backup / Restore ----
  if (segs[0] === 'library') {
    if (method === 'GET' && segs[1] === 'export' && segs.length === 2) {
      const backup = await exportLibraryBackup(assetStore)
      sendJson(res, 200, { filename: 'tavern-library-backup.json', backup })
      return true
    }
    if (method === 'POST' && segs[1] === 'import' && segs.length === 2) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      try {
        const result = await importLibraryBackup(assetStore, body)
        sendJson(res, 200, result)
      } catch (error: unknown) {
        sendJson(res, 400, {
          code: 'BAD_REQUEST',
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return true
    }
  }

  return false
}
