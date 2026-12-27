/**
 * Session-scoped Pure Tavern `/api/tavern/sessions/:sid/*` HTTP routes.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/sessions
 */

import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-workspace'
import { foldSurface, SessionId, SessionSeq, tavernMessageProjections, type SessionEvent } from '@deepseek-ai/dsh-session'
import { applyCastIncrementalPatch, formatIncrementalCastPrompt, type TavernCastIncrementalPatch } from '../cast-profile.ts'
import { createDefaultGroupConfig } from '../group-chat.ts'
import { getOrBuildBm25Index, type Bm25FloorDocument } from '../history-bm25.ts'
import { applyMvuCommands, parseInlineMvuCommands, stripMvuProtocolBlocks, toTavernVarMap } from '../mvu-engine.ts'
import { buildRevertCommitPayload, extractMvuTimeline } from '../mvu-rules.ts'
import {
  deriveSessionMvuProjection,
  findLatestAssistantFloor,
  indexEventsBySeq,
  inspectTavernPromptAssembly,
  isVisibleUserFloorSource,
  resolveFoldedFloorMessage,
  resolveLatestBackgroundStatus,
  resolveScenarioForSession,
  resolveSessionCandidates,
  resolveSessionGuides,
  resolveSessionPosture,
  resolveSessionSettings,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from '../prompt-assembler.ts'
import type { TavernSessionRadar, TavernVarMap } from '../types.ts'
import { formatTavernStoryExport } from '../story-exporter.ts'
import { computeLineDiff, summarizeDiffStats } from '../swipe-diff.ts'
import { evaluateWritingSkills, mergeWithBuiltinWritingSkills } from '../writing-skills.ts'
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

/** Yield visible folded user/assistant story floors in chronological order. */
function* iterVisibleRoleplayFloors(
  events: readonly SessionEvent[],
): Generator<{ readonly seq: number; readonly role: 'user' | 'assistant'; readonly raw: string }> {
  const eventBySeq = indexEventsBySeq(events)
  const folded = foldSurface(events, [...tavernMessageProjections])
  for (const seq of folded.nodes) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    if (msg.role === 'user' && !isVisibleUserFloorSource(msg.source.kind)) continue
    yield {
      seq,
      role: msg.role,
      raw: msg.content.map(c => c.type === 'text' ? c.text : '').join(''),
    }
  }
}

/**
 * Handle `/api/tavern/sessions/:sid/*` requests.
 * @param route - Shared per-request context.
 * @returns `true` when a session route matched, `false` otherwise.
 */
export async function handleSessionRoutes(route: TavernRouteContext): Promise<boolean> {
  const { ctx, assetStore, config, backgroundRunner, req, res, method, url, segs } = route
  const seg1 = segs[1] ?? ''
  const seg2 = segs[2] ?? ''
  const seg3 = segs[3] ?? ''

  // ---- Session-scoped MVU / Memories / Cast / Profile Freeze ----
  if (segs[0] === 'sessions' && segs.length >= 3) {
    const sessionId = SessionId(seg1)
    const resource = seg2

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
      const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
      const merged = assets.mergedWorldEntries

      if (segs.length === 3 && method === 'GET') {
        // The panel needs to know which script this session reads, so it can
        // show that one rather than whichever the library happens to list
        // first. The same resolution the turn-stopping hook advances.
        const script = scenario?.scriptId !== undefined
          ? await assetStore.getScript(scenario.scriptId)
          : assets.boundEvent?.data.cardId !== undefined
            ? await assetStore.getScriptForCard(assets.boundEvent.data.cardId)
            : null
        sendJson(res, 200, {
          ...deriveSessionMvuProjection(events, merged),
          ...(script !== null ? { scriptId: script.id } : {}),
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
        // Read again immediately before deriving: the handler's first read
        // happened before the body was consumed, so a turn-stopping commit
        // can land in between and a stale base would drop it.
        // oxlint-disable-next-line typescript/no-deprecated -- 提交前重读最新事件
        const fresh = session.snapshotEvents()
        const freshAssets = await resolveSessionTavernAssets(fresh, assetStore, scenario)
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
        const existing = (await assetStore.listCast(sessionId)).find(m => m.id === seg3)
        if (existing === undefined) {
          sendJson(res, 404, { error: 'CAST_MEMBER_NOT_FOUND' })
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
        const merged = applyCastIncrementalPatch(existing, patch)
        const saved = await assetStore.upsertCastMember(sessionId, merged)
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

    if (resource === 'prompt-preview' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      const activeAgentModel = ctx.get('agents')?.get(session.id)?.model.current()
        ?? ctx.get('agentDefaultModel')?.currentSelection()
      const draftUserMessage = url.searchParams.get('draft') ?? undefined
      const previewLimitParam = url.searchParams.get('previewLimit')
      const parsedPreviewLimit = previewLimitParam === null ? undefined : Number(previewLimitParam)
      const previewLimit = parsedPreviewLimit !== undefined
        && Number.isFinite(parsedPreviewLimit)
        && parsedPreviewLimit >= 0
        && parsedPreviewLimit <= 2_000_000
        ? parsedPreviewLimit
        : undefined
      const preview = await inspectTavernPromptAssembly({
        session,
        assetStore,
        config,
        scenario,
        ...(draftUserMessage !== undefined && draftUserMessage.trim() !== '' ? { draftUserMessage } : {}),
        ...(previewLimit !== undefined ? { previewLimit } : {}),
        ...(activeAgentModel !== undefined ? {
          activeModel: {
            provider: activeAgentModel.provider,
            model: activeAgentModel.model,
            ...(activeAgentModel.reasoningEffort !== undefined
              ? { reasoningEffort: activeAgentModel.reasoningEffort }
              : {}),
          },
        } : {}),
      })
      sendJson(res, 200, { preview })
      return true
    }

    if (resource === 'background' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 聚合本局候选项、人物姿势与后台状态
      const events = session.snapshotEvents()
      const cand = resolveSessionCandidates(events)
      sendJson(res, 200, {
        candidates: cand.candidates,
        candidatesTargetSeq: cand.targetSeq,
        candidatesGuidance: cand.guidance,
        posture: resolveSessionPosture(events),
        statuses: resolveLatestBackgroundStatus(events),
        settings: resolveSessionSettings(events),
      })
      return true
    }

    if (resource === 'candidates' && method === 'POST') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // The plugin always constructs a runner and passes it in.
      /* v8 ignore next -- the plugin entry always supplies a runner */
      if (backgroundRunner === undefined) { sendJson(res, 503, { error: 'BACKGROUND_UNAVAILABLE' }); return true }
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const guidance = typeof body['guidance'] === 'string' ? body['guidance'] : undefined
      const candidates = await backgroundRunner.generateCandidates(session, { guidance })
      sendJson(res, 200, { candidates })
      return true
    }

    if (resource === 'settlement' && segs[3] === 'retry' && method === 'POST') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // The plugin always constructs a runner and passes it in.
      /* v8 ignore next -- the plugin entry always supplies a runner */
      if (backgroundRunner === undefined) { sendJson(res, 503, { error: 'BACKGROUND_UNAVAILABLE' }); return true }
      await backgroundRunner.runSettlement(session)
      sendJson(res, 200, { ok: true })
      return true
    }

    if (resource === 'settings' && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const readMvuInjectMode = (v: unknown): 'summary' | 'display-only' | undefined =>
        v === 'summary' || v === 'display-only' ? v : undefined
      const readPromptMode = (v: unknown): 'full' | 'high-freedom' | 'minimal' | undefined =>
        v === 'full' || v === 'high-freedom' || v === 'minimal' ? v : undefined
      const readBackgroundModel = (v: unknown): { readonly provider: string; readonly model: string } | null | undefined => {
        if (v === null) return null
        if (v !== undefined && typeof v === 'object' && !Array.isArray(v)) {
          const rec = v as Record<string, unknown>
          if (typeof rec['provider'] === 'string' && typeof rec['model'] === 'string') {
            return { provider: rec['provider'], model: rec['model'] }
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
      session.append('tavern/settings-updated', {
        ...(autoCandidates !== undefined ? { autoCandidates } : {}),
        ...(mvuInjectMode !== undefined ? { mvuInjectMode } : {}),
        ...(promptMode !== undefined ? { promptMode } : {}),
        ...(injectWorldInfo !== undefined ? { injectWorldInfo } : {}),
        ...(injectPreset !== undefined ? { injectPreset } : {}),
        ...(injectPosture !== undefined ? { injectPosture } : {}),
        ...(injectGuides !== undefined ? { injectGuides } : {}),
        ...(injectWritingSkills !== undefined ? { injectWritingSkills } : {}),
        ...(backgroundModel !== undefined ? { backgroundModel } : {}),
        updatedAt: Date.now(),
      })
      // oxlint-disable-next-line typescript/no-deprecated -- 返回更新后的完整设置快照
      sendJson(res, 200, { settings: resolveSessionSettings(session.snapshotEvents()) })
      return true
    }

    if (resource === 'export-story' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 导出纯净故事 Markdown/TXT
      const events = session.snapshotEvents()
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
      const memories = await assetStore.listMemories(sessionId)
      const charName = assets.card?.name ?? scenario?.title ?? 'Character'
      const userName = resolveSessionUserName(events)
      const rawFormat = url.searchParams.get('format')
      const format = rawFormat === 'txt' ? 'txt' : 'markdown'
      const includeChapterSummaries = url.searchParams.get('chapters') !== '0'
      const result = formatTavernStoryExport({
        title: scenario?.title ?? charName,
        charName,
        userName,
        floors: [...iterVisibleRoleplayFloors(events)],
        memories,
        format,
        includeChapterSummaries,
      })
      sendJson(res, 200, result)
      return true
    }

    if (resource === 'history-search' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      const rawLimit = Number(url.searchParams.get('limit') ?? '20')
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20
      // oxlint-disable-next-line typescript/no-deprecated -- 按需检索本局可见楼层正文
      const events = session.snapshotEvents()
      const roleParam = url.searchParams.get('role')
      const roleFilter = roleParam === 'user' || roleParam === 'assistant' ? roleParam : undefined
      const docs: Bm25FloorDocument[] = []
      let floorNo = 0
      for (const floor of iterVisibleRoleplayFloors(events)) {
        floorNo += 1
        const clean = (floor.role === 'assistant' ? stripMvuProtocolBlocks(floor.raw) : floor.raw).trim()
        if (!clean) continue
        docs.push({ floor: floorNo, seq: floor.seq, role: floor.role, text: clean })
      }
      if (q !== '') {
        const latestSeq = events.at(-1)?.seq ?? 0
        const index = getOrBuildBm25Index(`route:${sessionId}:${String(latestSeq)}:${String(docs.length)}`, docs)
        const bm25Hits = index.search({
          query: q,
          limit: Math.min(20, limit),
          role: roleFilter,
          recencyBoost: 0.15,
        })
        if (bm25Hits.length > 0) {
          sendJson(res, 200, {
            totalFloors: floorNo,
            matches: bm25Hits.map(hit => ({
              floor: hit.floor,
              seq: hit.seq,
              role: hit.role,
              score: Number(hit.score.toFixed(3)),
              snippet: hit.snippet,
              matchedTerms: hit.matchedTerms,
            })),
          })
          return true
        }
        const fallback: Array<{ floor: number; seq: number; role: string; snippet: string }> = []
        for (let i = docs.length - 1; i >= 0; i--) {
          const d = docs[i]
          if (d === undefined) continue
          if (roleFilter !== undefined && d.role !== roleFilter) continue
          const idx = d.text.toLowerCase().indexOf(q)
          if (idx < 0) continue
          const start = Math.max(0, idx - 60)
          const end = Math.min(d.text.length, idx + q.length + 140)
          fallback.push({
            floor: d.floor,
            seq: d.seq,
            role: d.role,
            snippet: (start > 0 ? '…' : '') + d.text.slice(start, end) + (end < d.text.length ? '…' : ''),
          })
          if (fallback.length >= limit) break
        }
        sendJson(res, 200, { totalFloors: floorNo, matches: fallback })
        return true
      }
      const recent = docs
        .filter(d => roleFilter === undefined || d.role === roleFilter)
        .reverse()
        .slice(0, limit)
        .map(d => ({
          floor: d.floor,
          seq: d.seq,
          role: d.role,
          snippet: d.text.length > 180 ? `${d.text.slice(0, 180)}…` : d.text,
        }))
      sendJson(res, 200, { totalFloors: floorNo, matches: recent })
      return true
    }

    if (resource === 'auto-recall') {
      if (method === 'GET') {
        const cfg = await assetStore.getSessionConfig(sessionId)
        sendJson(res, 200, {
          autoRecallRelevantFloors: cfg?.autoRecallRelevantFloors === true,
          autoRecallTopK: cfg?.autoRecallTopK ?? 3,
        })
        return true
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readBoundedJson(req, res)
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

    if (resource === 'chapters' && segs[3] === 'summarize' && method === 'POST') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const force = body['force'] === undefined ? true : asOptionalBoolean(body['force'])
      if (force === undefined) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): force' })
        return true
      }
      // The plugin always constructs a runner and passes it in.
      /* v8 ignore next -- the plugin entry always supplies a runner */
      if (backgroundRunner === undefined) { sendJson(res, 503, { error: 'BACKGROUND_RUNNER_UNAVAILABLE' }); return true }
      const result = await backgroundRunner.summarizeChapterNow(session, { force })
      sendJson(res, 200, result)
      return true
    }

    if (resource === 'radar' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      // oxlint-disable-next-line typescript/no-deprecated -- 计算轻量场景状态雷达
      const events = session.snapshotEvents()
      const floors = [...iterVisibleRoleplayFloors(events)]
      const totalFloors = floors.length
      const memories = await assetStore.listMemories(sessionId)
      const lastSummarizedFloor = memories
        .filter(m => m.kind === 'summary')
        .reduce((max, m) => Math.max(max, m.floorEnd ?? 0), 0)
      const unsummarizedFloors = Math.max(0, totalFloors - lastSummarizedFloor)
      const cast = await assetStore.listCast(sessionId)
      const settings = resolveSessionSettings(events)
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      const recentTexts = floors.map(floor => stripMvuProtocolBlocks(floor.raw))
      const skillsEnabled = settings.promptMode !== 'minimal' && settings.injectWritingSkills !== false
      const posture = resolveSessionPosture(events)
      const activeIds = formatIncrementalCastPrompt({
        cast,
        recentTexts,
        postureCharacters: posture?.characters,
        maxFullProfiles: config.castTopN,
      }).activeIds
      const castById = new Map(cast.map(member => [member.id, member]))
      const activeCast: TavernSessionRadar['activeCast'] = activeIds
        .map(id => castById.get(id))
        .filter((member): member is NonNullable<typeof member> => member !== undefined)
        .map(member => ({
          id: member.id,
          name: member.name,
          ...(member.relationshipStage ? { relationshipStage: member.relationshipStage } : {}),
          ...(member.currentState?.mood ? { mood: member.currentState.mood } : {}),
          ...(member.currentState?.location ? { location: member.currentState.location } : {}),
        }))
      const activatedSkills: TavernSessionRadar['activatedSkills'] = skillsEnabled
        ? evaluateWritingSkills({
          skills: mergeWithBuiltinWritingSkills(await assetStore.listWritingSkills()),
          recentTexts,
          postureSummary: posture?.summary,
          scenarioId: scenario?.workspaceId,
          maxActive: config.writingSkillsMaxActive,
          scanMessages: config.writingSkillsScanMessages,
        }).activated.map(skill => ({
          id: skill.id,
          name: skill.name,
          sceneType: skill.sceneType,
        }))
        : []
      sendJson(res, 200, {
        totalFloors,
        lastSummarizedFloor,
        unsummarizedFloors,
        activeCast,
        activatedSkills,
      } satisfies TavernSessionRadar)
      return true
    }

    if (resource === 'profile' && segs[3] === 'freeze' && method === 'POST') {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const forceEnable = typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined
      const snapshot = await assetStore.freezeUserProfileForSession(sessionId, forceEnable)
      sendJson(res, 200, { snapshot })
      return true
    }

    if (resource === 'authors-note') {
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
        const body = await readBoundedJson(req, res)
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

    if (resource === 'context-budget') {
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
        const body = await readBoundedJson(req, res)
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
        const body = await readBoundedJson(req, res)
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
        sendJson(res, 200, { group: updated.groupConfig })
        return true
      }
      if (segs[3] === 'next-speaker' && method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const cardId = body['cardId']
        if (cardId !== null && typeof cardId !== 'string') {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): cardId' })
          return true
        }
        const updated = await assetStore.updateSessionConfig(sessionId, {
          groupConfig: { nextSpeakerCardId: cardId },
        })
        sendJson(res, 200, { group: updated.groupConfig })
        return true
      }
    }

    if (resource === 'bookmarks') {
      if (segs.length === 3 && method === 'GET') {
        sendJson(res, 200, { bookmarks: await assetStore.listBookmarks(sessionId) })
        return true
      }
      if (segs.length === 3 && method === 'POST') {
        const body = await readBoundedJson(req, res)
        if (body === null) return true
        const name = asOptionalString(body['name'])?.trim()
        const floorNo = asOptionalNumber(body['floorNo'])
        const targetSeq = asOptionalNumber(body['targetSeq'])
        if (!name || floorNo === undefined || targetSeq === undefined) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'name, floorNo, and targetSeq are required' })
          return true
        }
        const bad = rejectedFields(body, [
          { name: 'id', read: asOptionalString },
          { name: 'note', read: asOptionalString },
          { name: 'swipeIndex', read: asOptionalNumber },
          { name: 'mvuSummary', read: asOptionalString },
        ])
        if (bad.length > 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${bad.join(', ')}` })
          return true
        }
        const id = asOptionalString(body['id'])
        const swipeIndex = asOptionalNumber(body['swipeIndex'])
        const mvuSummary = asOptionalString(body['mvuSummary'])
        const bookmark = await assetStore.upsertBookmark(sessionId, {
          ...(id !== undefined ? { id } : {}),
          name,
          note: asString(body['note'], ''),
          floorNo,
          targetSeq,
          ...(swipeIndex !== undefined ? { swipeIndex } : {}),
          ...(mvuSummary !== undefined ? { mvuSummary } : {}),
        })
        sendJson(res, 200, { bookmark })
        return true
      }
      if (segs.length === 4 && method === 'DELETE') {
        const deleted = await assetStore.deleteBookmark(sessionId, seg3)
        sendJson(res, deleted ? 200 : 404, { deleted })
        return true
      }
    }

    if (resource === 'swipes' && segs.length === 5 && segs[4] === 'diff' && method === 'GET') {
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return true }
      const targetSeq = Number(seg3)
      if (!Number.isInteger(targetSeq) || targetSeq < 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid targetSeq' })
        return true
      }
      // oxlint-disable-next-line typescript/no-deprecated -- 收集同楼层多版 Swipe 原文以计算差异
      const events = session.snapshotEvents()
      const variants = new Map<number, string>()
      const targetFloor = events.find(ev => ev.seq === targetSeq)
      if (targetFloor?.type === 'tavern/greeting') {
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]
          if (ev?.type === 'tavern/card-bound') {
            ev.data.greetings.forEach((rawGreeting, idx) => {
              variants.set(idx, stripMvuProtocolBlocks(rawGreeting).trim())
            })
            break
          }
        }
      }
      for (const ev of events) {
        if (ev.seq === targetSeq && ev.type === 'assistant/message') {
          const text = ev.data.message.content.map(c => c.type === 'text' ? c.text : '').join('')
          variants.set(0, stripMvuProtocolBlocks(text).trim())
        } else if (ev.seq === targetSeq && ev.type === 'tavern/greeting') {
          const text = ev.data.message.content.map(c => c.type === 'text' ? c.text : '').join('')
          variants.set(ev.data.greetingIndex, stripMvuProtocolBlocks(text).trim())
        } else if (
          (ev.type === 'tavern/swipe-added' || ev.type === 'tavern/swipe-selected')
          && ev.data.targetSeq === targetSeq
        ) {
          const text = ev.data.message.content.map(c => c.type === 'text' ? c.text : '').join('')
          variants.set(ev.data.swipeIndex, stripMvuProtocolBlocks(text).trim())
        } else if (ev.type === 'tavern/message-edited' && ev.data.targetSeq === targetSeq) {
          const text = ev.data.message.content.map(c => c.type === 'text' ? c.text : '').join('')
          variants.set(ev.data.swipeIndex ?? 0, stripMvuProtocolBlocks(text).trim())
        }
      }
      if (variants.size === 0) {
        sendJson(res, 404, { code: 'NOT_FOUND', error: `No swipeable floor found at seq ${String(targetSeq)}` })
        return true
      }
      const indexA = Number(url.searchParams.get('a') ?? 0)
      const indexB = Number(url.searchParams.get('b') ?? 1)
      const textA = variants.get(indexA)
      const textB = variants.get(indexB)
      if (textA === undefined || textB === undefined) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Swipe variant ${String(indexA)} or ${String(indexB)} does not exist` })
        return true
      }
      const diff = computeLineDiff(textA, textB)
      sendJson(res, 200, {
        targetSeq,
        swipeCount: variants.size,
        indexA,
        indexB,
        diff,
        stats: summarizeDiffStats(diff),
      })
      return true
    }
  }

  return false
}
