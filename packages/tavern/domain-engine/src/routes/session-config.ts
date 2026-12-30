/**
 * Session-configuration Pure Tavern `/api/tavern/sessions/:sid/*` routes.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/session-config
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { ensureCardsSeededInCast } from '../cast-profile.ts'
import { createDefaultGroupConfig } from '../group-chat.ts'
import { resolveSessionSettings } from '../prompt-assembler.ts'
import {
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalString,
  asOptionalStringArray,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

async function readConfigUpdate({ ctx, req, res }: TavernRouteContext, sessionId: SessionId) {
  if (ctx.sessions.get(sessionId) === undefined) {
    sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
    return null
  }
  const body = await readBoundedJson(req, res)
  if (body === null) return null
  if (ctx.sessions.get(sessionId) === undefined) {
    sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
    return null
  }
  return body
}

/**
 * 处理会话设置与资产配置。写入仅限已加载的会话，读取配置时仍可使用默认值。
 * @param route - Shared per-request context.
 * @param sessionId - Session identifier from the request path.
 * @param resource - Second path segment beneath `sessions/:sid`.
 * @returns `true` when a configuration route matched, `false` otherwise.
 */
export async function handleSessionConfigRoutes(
  route: TavernRouteContext,
  sessionId: SessionId,
  resource: string,
): Promise<boolean> {
  const { ctx, assetStore, req, res, method, segs } = route

  if (resource === 'scripts') {
    const list = method === 'GET' && segs.length === 3
    const setCursor = method === 'POST' && segs.length === 5 && segs[4] === 'cursor'
    if (!list && !setCursor) return false
    if (ctx.sessions.get(sessionId) === undefined) {
      sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
      return true
    }
    if (list) {
      sendJson(res, 200, { scripts: await assetStore.listScripts(sessionId) })
      return true
    }
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    if (ctx.sessions.get(sessionId) === undefined) {
      sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
      return true
    }
    const cursorIndex = asOptionalNumber(body['cursorIndex'])
    if (cursorIndex === undefined || !Number.isInteger(cursorIndex) || cursorIndex < 0) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'cursorIndex 必须是从零开始的整数。' })
      return true
    }
    const script = await assetStore.getScript(segs[3] ?? '')
    if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return true }
    if (cursorIndex >= script.chunks.length) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'cursorIndex 超出剧本分幕范围。' })
      return true
    }
    if (ctx.sessions.get(sessionId) === undefined) {
      sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
      return true
    }
    const saved = await assetStore.setSessionScriptCursor(sessionId, script.id, cursorIndex)
    sendJson(res, 200, { script: { ...script, cursorIndex: saved } })
    return true
  }

  if (resource === 'settings' && segs.length === 3 && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
    const session = ctx.sessions.get(sessionId)
    if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const liveSession = ctx.sessions.get(sessionId)
    if (liveSession === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
    const readMvuInjectMode = (v: unknown): 'summary' | 'display-only' | undefined =>
      v === 'summary' || v === 'display-only' ? v : undefined
    const readPromptMode = (v: unknown): 'full' | 'high-freedom' | 'minimal' | undefined =>
      v === 'full' || v === 'high-freedom' || v === 'minimal' ? v : undefined
    const readBackgroundModel = (v: unknown): { readonly provider: string; readonly model: string } | null | undefined => {
      if (v === null) return null
      if (v !== undefined && typeof v === 'object' && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>
        if (typeof rec['provider'] === 'string' && typeof rec['model'] === 'string') {
          const provider = rec['provider'].trim()
          const model = rec['model'].trim()
          if (provider.length > 0 && model.length > 0) return { provider, model }
        }
      }
      return undefined
    }
    const rejected = rejectedFields(body, [
      { name: 'autoCandidates', read: asOptionalBoolean },
      { name: 'mvuInjectMode', read: readMvuInjectMode },
      { name: 'promptMode', read: readPromptMode },
      { name: 'injectWorldInfo', read: asOptionalBoolean },
      { name: 'injectPreset', read: asOptionalBoolean },
      { name: 'injectPosture', read: asOptionalBoolean },
      { name: 'injectGuides', read: asOptionalBoolean },
      { name: 'injectWritingSkills', read: asOptionalBoolean },
      { name: 'backgroundModel', read: readBackgroundModel },
    ])
    if (rejected.length > 0) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
      return true
    }
    const autoCandidates = asOptionalBoolean(body['autoCandidates'])
    const mvuInjectMode = readMvuInjectMode(body['mvuInjectMode'])
    const promptMode = readPromptMode(body['promptMode'])
    const injectWorldInfo = asOptionalBoolean(body['injectWorldInfo'])
    const injectPreset = asOptionalBoolean(body['injectPreset'])
    const injectPosture = asOptionalBoolean(body['injectPosture'])
    const injectGuides = asOptionalBoolean(body['injectGuides'])
    const injectWritingSkills = asOptionalBoolean(body['injectWritingSkills'])
    const backgroundModel = readBackgroundModel(body['backgroundModel'])
    const patch = {
      ...(autoCandidates !== undefined ? { autoCandidates } : {}),
      ...(mvuInjectMode !== undefined ? { mvuInjectMode } : {}),
      ...(promptMode !== undefined ? { promptMode } : {}),
      ...(injectWorldInfo !== undefined ? { injectWorldInfo } : {}),
      ...(injectPreset !== undefined ? { injectPreset } : {}),
      ...(injectPosture !== undefined ? { injectPosture } : {}),
      ...(injectGuides !== undefined ? { injectGuides } : {}),
      ...(injectWritingSkills !== undefined ? { injectWritingSkills } : {}),
      ...(backgroundModel !== undefined ? { backgroundModel } : {}),
    }
    if (Object.keys(patch).length > 0) {
      liveSession.append('tavern/settings-updated', { ...patch, updatedAt: Date.now() })
    }
    // oxlint-disable-next-line typescript/no-deprecated -- 返回更新后的完整设置快照
    sendJson(res, 200, { settings: resolveSessionSettings(liveSession.snapshotEvents()) })
    return true
  }

  if (resource === 'auto-recall' && segs.length === 3) {
    if (method === 'GET') {
      const cfg = await assetStore.getSessionConfig(sessionId)
      sendJson(res, 200, {
        autoRecallRelevantFloors: cfg?.autoRecallRelevantFloors === true,
        autoRecallTopK: cfg?.autoRecallTopK ?? 3,
      })
      return true
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readConfigUpdate(route, sessionId)
      if (body === null) return true
      const bad = rejectedFields(body, [
        { name: 'autoRecallRelevantFloors', read: asOptionalBoolean },
        { name: 'autoRecallTopK', read: asOptionalNumber },
      ])
      if (bad.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${bad.join(', ')}` })
        return true
      }
      const updated = await assetStore.updateSessionConfig(sessionId, {
        ...(typeof body['autoRecallRelevantFloors'] === 'boolean'
          ? { autoRecallRelevantFloors: body['autoRecallRelevantFloors'] }
          : {}),
        ...(typeof body['autoRecallTopK'] === 'number'
          ? { autoRecallTopK: body['autoRecallTopK'] }
          : {}),
      })
      sendJson(res, 200, {
        autoRecallRelevantFloors: updated.autoRecallRelevantFloors === true,
        autoRecallTopK: updated.autoRecallTopK ?? 3,
      })
      return true
    }
  }

  if (resource === 'authors-note' && segs.length === 3) {
    if (method === 'GET') {
      const cfg = await assetStore.getSessionConfig(sessionId)
      sendJson(res, 200, {
        authorsNote: cfg?.authorsNote ?? {
          content: '',
          enabled: false,
          depth: 4,
          role: 'system',
          interval: 1,
          position: 'in_chat',
          updatedAt: 0,
        },
      })
      return true
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readConfigUpdate(route, sessionId)
      if (body === null) return true
      const bad = rejectedFields(body, [
        { name: 'content', read: asOptionalString },
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'depth', read: asOptionalNumber },
        { name: 'interval', read: asOptionalNumber },
        { name: 'role', read: v => (v === 'system' || v === 'user' || v === 'assistant' ? v : undefined) },
        { name: 'position', read: v => (v === 'in_chat' || v === 'before_scenario' || v === 'after_scenario' ? v : undefined) },
      ])
      if (bad.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${bad.join(', ')}` })
        return true
      }
      const role = body['role']
      const position = body['position']
      const updated = await assetStore.updateSessionConfig(sessionId, {
        authorsNote: {
          ...(typeof body['content'] === 'string' ? { content: body['content'] } : {}),
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(typeof body['depth'] === 'number' ? { depth: body['depth'] } : {}),
          ...(typeof body['interval'] === 'number' ? { interval: body['interval'] } : {}),
          ...(role === 'system' || role === 'user' || role === 'assistant' ? { role } : {}),
          ...(position === 'in_chat' || position === 'before_scenario' || position === 'after_scenario' ? { position } : {}),
        },
      })
      sendJson(res, 200, { authorsNote: updated.authorsNote })
      return true
    }
  }

  if (resource === 'context-budget' && segs.length === 3) {
    if (method === 'GET') {
      const cfg = await assetStore.getSessionConfig(sessionId)
      sendJson(res, 200, {
        contextBudget: cfg?.contextBudget ?? {
          maxContextTokens: 0,
          reserveResponseTokens: 1024,
          worldInfoBudgetRatio: 0.25,
          memoryBudgetRatio: 0.15,
          trimStrategy: 'keep_greeting_and_tail',
        },
      })
      return true
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readConfigUpdate(route, sessionId)
      if (body === null) return true
      const bad = rejectedFields(body, [
        { name: 'maxContextTokens', read: asOptionalNumber },
        { name: 'reserveResponseTokens', read: asOptionalNumber },
        { name: 'worldInfoBudgetRatio', read: asOptionalNumber },
        { name: 'memoryBudgetRatio', read: asOptionalNumber },
        { name: 'trimStrategy', read: v => (v === 'oldest_first' || v === 'keep_greeting_and_tail' ? v : undefined) },
      ])
      if (bad.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${bad.join(', ')}` })
        return true
      }
      const trimStrategy = body['trimStrategy']
      const updated = await assetStore.updateSessionConfig(sessionId, {
        contextBudget: {
          ...(typeof body['maxContextTokens'] === 'number' ? { maxContextTokens: body['maxContextTokens'] } : {}),
          ...(typeof body['reserveResponseTokens'] === 'number' ? { reserveResponseTokens: body['reserveResponseTokens'] } : {}),
          ...(typeof body['worldInfoBudgetRatio'] === 'number' ? { worldInfoBudgetRatio: body['worldInfoBudgetRatio'] } : {}),
          ...(typeof body['memoryBudgetRatio'] === 'number' ? { memoryBudgetRatio: body['memoryBudgetRatio'] } : {}),
          ...(trimStrategy === 'oldest_first' || trimStrategy === 'keep_greeting_and_tail' ? { trimStrategy } : {}),
        },
      })
      sendJson(res, 200, { contextBudget: updated.contextBudget })
      return true
    }
  }

  if (resource === 'group') {
    if (segs.length === 3 && method === 'GET') {
      const cfg = await assetStore.getSessionConfig(sessionId)
      sendJson(res, 200, { group: cfg?.groupConfig ?? createDefaultGroupConfig(sessionId) })
      return true
    }
    if (segs.length === 3 && (method === 'PUT' || method === 'PATCH')) {
      const body = await readConfigUpdate(route, sessionId)
      if (body === null) return true
      const strategyReader = (v: unknown) => (
        v === 'natural' || v === 'round_robin' || v === 'manual' || v === 'random' ? v : undefined
      )
      const talkReader = (v: unknown): Readonly<Record<string, number>> | undefined => {
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
        const entries = Object.entries(v as Record<string, unknown>)
        return entries.every(([, val]) => typeof val === 'number' && Number.isFinite(val))
          ? (v as Record<string, number>)
          : undefined
      }
      const bad = rejectedFields(body, [
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'memberCardIds', read: asOptionalStringArray },
        { name: 'mutedCardIds', read: asOptionalStringArray },
        { name: 'strategy', read: strategyReader },
        { name: 'allowSelfResponse', read: asOptionalBoolean },
        { name: 'talkativenessByCardId', read: talkReader },
        { name: 'nextSpeakerCardId', read: v => (v === null || typeof v === 'string' ? v : undefined) },
      ])
      if (bad.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${bad.join(', ')}` })
        return true
      }
      const rawStrategy = strategyReader(body['strategy'])
      const rawMembers = asOptionalStringArray(body['memberCardIds'])
      const rawMuted = asOptionalStringArray(body['mutedCardIds'])
      const rawTalk = talkReader(body['talkativenessByCardId'])
      const rawNext = body['nextSpeakerCardId']
      let cards: NonNullable<Awaited<ReturnType<typeof assetStore.getCard>>>[] = []
      if (rawMembers !== undefined && rawMembers.length > 0) {
        const foundCards = await Promise.all(rawMembers.map(id => assetStore.getCard(id)))
        cards = foundCards.filter((card): card is NonNullable<typeof card> => card !== null)
      }
      if (ctx.sessions.get(sessionId) === undefined) {
        sendJson(res, 404, { error: 'SESSION_NOT_FOUND' })
        return true
      }
      const updated = await assetStore.updateSessionConfig(sessionId, {
        groupConfig: {
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(rawMembers !== undefined ? { memberCardIds: rawMembers } : {}),
          ...(rawMuted !== undefined ? { mutedCardIds: rawMuted } : {}),
          ...(rawStrategy !== undefined ? { strategy: rawStrategy } : {}),
          ...(typeof body['allowSelfResponse'] === 'boolean' ? { allowSelfResponse: body['allowSelfResponse'] } : {}),
          ...(rawTalk !== undefined ? { talkativenessByCardId: rawTalk } : {}),
          ...(rawNext === null || typeof rawNext === 'string' ? { nextSpeakerCardId: rawNext } : {}),
        },
      })
      if (cards.length > 0) await ensureCardsSeededInCast(assetStore, sessionId, cards)
      sendJson(res, 200, { group: updated.groupConfig })
      return true
    }
    if (segs.length === 4 && segs[3] === 'next-speaker' && method === 'POST') {
      const body = await readConfigUpdate(route, sessionId)
      if (body === null) return true
      const cardId = body['cardId']
      if (cardId !== null && typeof cardId !== 'string') {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): cardId' })
        return true
      }
      const updated = await assetStore.updateSessionConfig(sessionId, {
        groupConfig: { nextSpeakerCardId: cardId?.trim() || null },
      })
      sendJson(res, 200, { group: updated.groupConfig })
      return true
    }
  }

  return false
}
