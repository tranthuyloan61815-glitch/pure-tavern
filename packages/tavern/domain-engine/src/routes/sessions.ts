/**
 * Session-scoped Pure Tavern `/api/tavern/sessions/:sid/*` HTTP routes.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/sessions
 */

import type {} from '@deepseek-ai/dsh-workspace'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { applyCastIncrementalPatch, type TavernCastIncrementalPatch } from '../cast-profile.ts'
import { applyMvuCommands, parseInlineMvuCommands, stripMvuProtocolBlocks, toTavernVarMap } from '../mvu-engine.ts'
import { buildRevertCommitPayload, extractMvuTimeline } from '../mvu-rules.ts'
import {
  deriveSessionMvuProjection,
  findLatestAssistantFloor,
  resolveScenarioForSession,
  resolveSessionGuides,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from '../prompt-assembler.ts'
import type { TavernRecentFloorSummary, TavernVarMap } from '../types.ts'
import { handleSessionConfigRoutes } from './session-config.ts'
import { handleSessionStoryRoutes, iterVisibleRoleplayFloors } from './session-story.ts'
import {
  asOptionalBoolean,
  asOptionalMemoryKind,
  asOptionalNumber,
  asOptionalString,
  asOptionalStringArray,
  asString,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

/**
 * Handle `/api/tavern/sessions/:sid/*` requests.
 * @param route - Shared per-request context.
 * @returns `true` when a session route matched, `false` otherwise.
 */
export async function handleSessionRoutes(route: TavernRouteContext): Promise<boolean> {
  const { ctx, assetStore, req, res, method, segs } = route
  const seg1 = segs[1] ?? ''
  const seg2 = segs[2] ?? ''
  const seg3 = segs[3] ?? ''

  // ---- 会话变量、记忆、演员与玩家设置 ----
  if (segs[0] === 'sessions' && segs.length >= 3) {
    const sessionId = SessionId(seg1)
    const resource = seg2

    if (await handleSessionConfigRoutes(route, sessionId, resource)) return true

    if (resource === 'mvu') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 计算实时 MVU 投影视图
      const events = session.snapshotEvents()

      if (segs[3] === 'timeline' && method === 'GET') {
        sendJson(res, 200, { timeline: extractMvuTimeline(events) })
        return true
      }
      if (segs[3] === 'revert' && method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const seq = asOptionalNumber(body['seq'])
        if (seq === undefined || !Number.isInteger(seq) || seq < 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): seq' })
          return true
        }
        // oxlint-disable-next-line typescript/no-deprecated -- 回滚前重读最新事件流
        const fresh = session.snapshotEvents()
        const revert = buildRevertCommitPayload(fresh, seq)
        if (revert === null) {
          sendJson(res, 404, { code: 'NOT_FOUND', error: `MVU snapshot #${String(seq)} not found` })
          return true
        }
        const floor = findLatestAssistantFloor(fresh)
        const anchorSeq = floor?.targetSeq ?? fresh.at(-1)?.seq ?? SessionSeq(0)
        const anchorSwipe = floor?.swipeIndex
        session.append('tavern/state-committed', {
          targetSeq: anchorSeq,
          ...(anchorSwipe !== undefined ? { swipeIndex: anchorSwipe } : {}),
          variables: revert.variables,
          summary: revert.summary,
        })
        sendJson(res, 200, {
          revertedFromSeq: revert.revertedFromSeq,
          variables: revert.variables,
          summary: revert.summary,
        })
        return true
      }

      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      if (segs.length === 3 && method === 'GET') {
        const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
        const merged = assets.mergedWorldEntries
        // The panel needs to know which script this session reads, so it can
        // show that one rather than whichever the library happens to list
        // first. The same resolution the turn-stopping hook advances.
        const script = scenario?.scriptId
          ? await assetStore.resolveScriptForSession(scenario.scriptId, sessionId)
          : assets.boundEvent?.data.cardId !== undefined
            ? await assetStore.getScriptForCard(assets.boundEvent.data.cardId, sessionId)
            : null
        const recentFloors: TavernRecentFloorSummary[] = []
        let floorNo = 0
        for (const floor of iterVisibleRoleplayFloors(session)) {
          floorNo += 1
          const preview = stripMvuProtocolBlocks(floor.raw).replace(/\s+/gu, ' ').slice(0, 60)
          recentFloors.push({ floor: floorNo, seq: floor.seq, role: floor.role, preview })
          if (recentFloors.length > 20) recentFloors.shift()
        }
        const cardId = assets.card?.cardId ?? assets.boundEvent?.data.cardId
        const cardName = assets.card?.name ?? assets.boundEvent?.data.cardName
        const cardTags = assets.card?.tags
        const worldBookIds = scenario?.worldInfoIds
        sendJson(res, 200, {
          ...deriveSessionMvuProjection(events, merged),
          ...(script !== null ? { scriptId: script.id, activeScript: script } : {}),
          ...(cardId !== undefined ? { cardId } : {}),
          ...(cardName !== undefined ? { cardName } : {}),
          ...(cardTags !== undefined ? { cardTags } : {}),
          ...(worldBookIds !== undefined && worldBookIds.length > 0 ? { worldBookIds } : {}),
          recentFloors,
        })
        return true
      }
      if (method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        // A body carrying neither a script nor a variable tree used to fall
        // through both branches, leave the tree unchanged, and answer 200 —
        // so a malformed request looked applied.
        const hasScript = body['script'] !== undefined
        const hasVariables = body['variables'] !== undefined
        if (!hasScript && !hasVariables) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'script or variables is required' })
          return true
        }
        if (hasScript && typeof body['script'] !== 'string') {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): script' })
          return true
        }
        if (hasVariables && (body['variables'] === null || typeof body['variables'] !== 'object' || Array.isArray(body['variables']))) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): variables' })
          return true
        }
        // oxlint-disable-next-line typescript/no-deprecated -- 请求体读取期间可能重新绑定角色卡
        const freshAssets = await resolveSessionTavernAssets(session.snapshotEvents(), assetStore, scenario)
        // oxlint-disable-next-line typescript/no-deprecated -- 提交前重读最新事件
        const fresh = session.snapshotEvents()
        const current = deriveSessionMvuProjection(fresh, freshAssets.mergedWorldEntries)
        let nextVariables: TavernVarMap = current.variables
        let summary = 'Manual variable update'
        if (hasScript) {
          const cmds = parseInlineMvuCommands(body['script'] as string)
          const applied = applyMvuCommands(current.variables, cmds)
          nextVariables = applied.nextState
        } else {
          nextVariables = toTavernVarMap(body['variables'])
          summary = asString(body['summary'], summary)
        }
        // `toTavernVarMap` always builds a new tree, so the reference the
        // derivation held never matches.
        /* v8 ignore next 3 -- a converted tree is always a new object */
        if (nextVariables === current.variables) {
          // Nothing to commit; appending an identical tree would grow the log.
          sendJson(res, 200, { variables: nextVariables, summary })
          return true
        }
        const floor = findLatestAssistantFloor(fresh)
        const anchorSeq = floor?.targetSeq ?? fresh.at(-1)?.seq ?? SessionSeq(0)
        const anchorSwipe = floor?.swipeIndex
        session.append('tavern/state-committed', {
          targetSeq: anchorSeq,
          ...(anchorSwipe !== undefined ? { swipeIndex: anchorSwipe } : {}),
          variables: nextVariables,
          summary,
        })
        sendJson(res, 200, { variables: nextVariables, summary })
        return true
      }
    }

    if (resource === 'memories') {
      if (method === 'GET') {
        sendJson(res, 200, { memories: await assetStore.listMemories(sessionId) })
        return true
      }
      if (method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const rejected = rejectedFields(body, [
          { name: 'id', read: asOptionalString },
          { name: 'kind', read: asOptionalMemoryKind },
          { name: 'pinned', read: asOptionalBoolean },
          { name: 'floorStart', read: asOptionalNumber },
          { name: 'floorEnd', read: asOptionalNumber },
        ])
        if (rejected.length > 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
          return true
        }
        const floorStart = asOptionalNumber(body['floorStart'])
        const floorEnd = asOptionalNumber(body['floorEnd'])
        const entry = await assetStore.upsertMemory(sessionId, {
          ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
          kind: body['kind'] === 'pinned' || body['kind'] === 'summary' ? body['kind'] : 'note',
          title: asString(body['title'], 'Story Note'),
          content: asString(body['content']),
          pinned: Boolean(body['pinned']),
          ...(floorStart !== undefined && Number.isInteger(floorStart) && floorStart >= 0 ? { floorStart } : {}),
          ...(floorEnd !== undefined && Number.isInteger(floorEnd) && floorEnd >= 0 ? { floorEnd } : {}),
        })
        sendJson(res, 200, { memory: entry })
        return true
      }
      if (method === 'DELETE' && segs.length === 4) {
        const deleted = await assetStore.deleteMemory(sessionId, seg3)
        sendJson(res, deleted ? 200 : 404, { deleted })
        return true
      }
    }

    if (resource === 'cast') {
      if (method === 'GET') {
        sendJson(res, 200, { cast: await assetStore.listCast(sessionId) })
        return true
      }
      if (method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const rejected = rejectedFields(body, [
          { name: 'id', read: asOptionalString },
          { name: 'aliases', read: asOptionalStringArray },
          { name: 'presentInScene', read: asOptionalBoolean },
          { name: 'relationshipStage', read: asOptionalString },
        ])
        if (rejected.length > 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
          return true
        }
        const presentInScene = asOptionalBoolean(body['presentInScene'])
        const relationshipStage = asOptionalString(body['relationshipStage'])
        const rawState = body['currentState']
        const currentState = rawState !== null && typeof rawState === 'object' && !Array.isArray(rawState)
          ? (() => {
            const rec = rawState as Record<string, unknown>
            return {
              ...(typeof rec['mood'] === 'string' ? { mood: rec['mood'] } : {}),
              ...(typeof rec['location'] === 'string' ? { location: rec['location'] } : {}),
              ...(typeof rec['outfitOverride'] === 'string' ? { outfitOverride: rec['outfitOverride'] } : {}),
              ...(typeof rec['condition'] === 'string' ? { condition: rec['condition'] } : {}),
            }
          })()
          : undefined
        const rawMilestones = Array.isArray(body['milestones']) ? body['milestones'] : undefined
        const milestones = rawMilestones
          ?.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
          .map((item, idx) => ({
            id: asString(item['id'], `ms-${Date.now()}-${idx}`),
            ...(typeof item['floor'] === 'number' && Number.isFinite(item['floor']) ? { floor: item['floor'] } : {}),
            summary: asString(item['summary']).trim(),
            createdAt: typeof item['createdAt'] === 'number' && Number.isFinite(item['createdAt']) ? item['createdAt'] : Date.now(),
          }))
          .filter(item => item.summary !== '')
        const rawSecrets = Array.isArray(body['secrets']) ? body['secrets'] : undefined
        const secrets = rawSecrets
          ?.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
          .map((item, idx) => ({
            id: asString(item['id'], `sec-${Date.now()}-${idx}`),
            text: asString(item['text']).trim(),
            revealed: item['revealed'] === true,
          }))
          .filter(item => item.text !== '')
        const member = await assetStore.upsertCastMember(sessionId, {
          ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
          name: asString(body['name'], 'NPC'),
          aliases: Array.isArray(body['aliases']) ? body['aliases'].map(String) : [],
          roleSummary: asString(body['roleSummary']),
          motivation: asString(body['motivation']),
          personality: asString(body['personality']),
          appearance: asString(body['appearance']),
          outfit: asString(body['outfit']),
          speechStyle: asString(body['speechStyle']),
          relationships: asString(body['relationships']),
          ...(presentInScene !== undefined ? { presentInScene } : {}),
          ...(relationshipStage !== undefined ? { relationshipStage } : {}),
          ...(currentState !== undefined ? { currentState } : {}),
          ...(milestones !== undefined ? { milestones } : {}),
          ...(secrets !== undefined ? { secrets } : {}),
        })
        sendJson(res, 200, { member })
        return true
      }
      if (method === 'PATCH' && segs.length === 4) {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const rejected = rejectedFields(body, [
          { name: 'presentInScene', read: asOptionalBoolean },
          { name: 'relationshipStage', read: asOptionalString },
        ])
        if (rejected.length > 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
          return true
        }
        const rawState = body['currentState']
        const currentState = rawState !== null && typeof rawState === 'object' && !Array.isArray(rawState)
          ? (() => {
            const rec = rawState as Record<string, unknown>
            return {
              ...(typeof rec['mood'] === 'string' ? { mood: rec['mood'] } : {}),
              ...(typeof rec['location'] === 'string' ? { location: rec['location'] } : {}),
              ...(typeof rec['outfitOverride'] === 'string' ? { outfitOverride: rec['outfitOverride'] } : {}),
              ...(typeof rec['condition'] === 'string' ? { condition: rec['condition'] } : {}),
            }
          })()
          : undefined
        const addMilestones = Array.isArray(body['addMilestones'])
          ? body['addMilestones']
            .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
            .map(item => ({
              ...(typeof item['floor'] === 'number' && Number.isFinite(item['floor']) ? { floor: item['floor'] } : {}),
              summary: asString(item['summary']).trim(),
            }))
            .filter(item => item.summary !== '')
          : undefined
        const upsertSecrets = Array.isArray(body['upsertSecrets'])
          ? body['upsertSecrets']
            .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
            .map(item => ({
              ...(typeof item['id'] === 'string' ? { id: item['id'] } : {}),
              text: asString(item['text']).trim(),
              ...(typeof item['revealed'] === 'boolean' ? { revealed: item['revealed'] } : {}),
            }))
            .filter(item => item.text !== '')
          : undefined
        const presentInScene = asOptionalBoolean(body['presentInScene'])
        const relationshipStage = asOptionalString(body['relationshipStage'])
        const patch: TavernCastIncrementalPatch = {
          ...(presentInScene !== undefined ? { presentInScene } : {}),
          ...(relationshipStage !== undefined ? { relationshipStage } : {}),
          ...(currentState !== undefined ? { currentState } : {}),
          ...(addMilestones !== undefined ? { addMilestones } : {}),
          ...(upsertSecrets !== undefined ? { upsertSecrets } : {}),
        }
        const saved = await assetStore.patchCastMember(sessionId, seg3, current => applyCastIncrementalPatch(current, patch))
        if (saved === null) {
          sendJson(res, 404, { error: 'CAST_MEMBER_NOT_FOUND' })
          return true
        }
        sendJson(res, 200, { member: saved })
        return true
      }
      if (method === 'DELETE' && segs.length === 4) {
        const deleted = await assetStore.deleteCastMember(sessionId, seg3)
        sendJson(res, deleted ? 200 : 404, { deleted })
        return true
      }
    }

    if (resource === 'guide') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 读取本局持续 Guide 列表
      const events = session.snapshotEvents()
      if (method === 'GET') {
        sendJson(res, 200, { guides: resolveSessionGuides(events, false) })
        return true
      }
      if (method === 'PUT' || method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        // A `guides` field that is not an array used to become an empty list,
        // which cleared every guide the session had and answered 200.
        const rawGuides = body['guides']
        if (rawGuides !== undefined && !Array.isArray(rawGuides)) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): guides' })
          return true
        }
        const rawList = Array.isArray(rawGuides) ? rawGuides : []
        if (!rawList.every((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): guides' })
          return true
        }
        const guides = rawList
          .map((item, idx) => ({
            id: asString(item['id'], `guide-${Date.now()}-${idx}`),
            text: asString(item['text']).trim(),
            enabled: item['enabled'] !== false,
            createdAt: typeof item['createdAt'] === 'number' ? item['createdAt'] : Date.now(),
          }))
          .filter(item => item.text !== '')
        session.append('tavern/guide-updated', { guides, updatedAt: Date.now() })
        sendJson(res, 200, { guides })
        return true
      }
    }

    if (resource === 'player-name') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 读取本局玩家称呼
      const events = session.snapshotEvents()
      if (method === 'GET') {
        sendJson(res, 200, { userName: resolveSessionUserName(events) })
        return true
      }
      if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const userName = asString(body['userName']).trim()
        if (!userName) { sendJson(res, 400, { code: 'BAD_REQUEST', error: 'userName is required' }); return true }
        session.append('tavern/player-updated', { userName, updatedAt: Date.now() })
        sendJson(res, 200, { userName })
        return true
      }
    }

    return handleSessionStoryRoutes(route, sessionId, resource)
  }

  return false
}
