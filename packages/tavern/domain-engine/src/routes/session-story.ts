/** 会话的剧情导出、检索、后台任务和诊断路由。 */

import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { formatIncrementalCastPrompt } from '../cast-profile.ts'
import { getOrBuildBm25Index, type Bm25FloorDocument } from '../history-bm25.ts'
import { stripMvuProtocolBlocks } from '../mvu-engine.ts'
import {
  getCachedSessionFold,
  inspectTavernPromptAssembly,
  isVisibleUserFloorSource,
  resolveFoldedFloorMessage,
  resolveLatestBackgroundStatus,
  resolveScenarioForSession,
  resolveSessionCandidates,
  resolveSessionPosture,
  resolveSessionSettings,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from '../prompt-assembler.ts'
import type { TavernSessionRadar } from '../types.ts'
import { formatTavernStoryExport } from '../story-exporter.ts'
import { computeLineDiff, summarizeDiffStats } from '../swipe-diff.ts'
import { evaluateWritingSkills, mergeWithBuiltinWritingSkills } from '../writing-skills.ts'
import {
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalString,
  asString,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

/**
 * 按时间顺序遍历折叠后仍可见的玩家与助手楼层，供剧情路由和 MVU 重算共用。
 * @param session - 当前游玩会话。
 * @returns 带楼层序号、角色和原始正文的迭代器。
 */
export function* iterVisibleRoleplayFloors(
  session: Session,
): Generator<{ readonly seq: number; readonly role: 'user' | 'assistant'; readonly raw: string }> {
  const { events, eventBySeq, folded } = getCachedSessionFold(session)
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
 * 处理指定会话的剧情和诊断请求。
 * @param route - 请求上下文。
 * @param sessionId - 路径中的会话标识。
 * @param resource - 会话标识后的资源段。
 * @returns 是否已处理该请求。
 */
export async function handleSessionStoryRoutes(
  route: TavernRouteContext,
  sessionId: SessionId,
  resource: string,
): Promise<boolean> {
  const { ctx, assetStore, config, backgroundRunner, req, res, method, url, segs } = route
  const seg3 = segs[3] ?? ''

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
      floors: [...iterVisibleRoleplayFloors(session)],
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
    for (const floor of iterVisibleRoleplayFloors(session)) {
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
    const floors = [...iterVisibleRoleplayFloors(session)]
    const totalFloors = floors.length
    const memories = await assetStore.listMemories(sessionId)
    const lastSummarizedFloor = memories
      .filter(m => m.kind === 'summary')
      .reduce((max, m) => Math.max(max, m.floorEnd ?? 0), 0)
    const unsummarizedFloors = Math.max(0, totalFloors - lastSummarizedFloor)
    const cast = await assetStore.listCast(sessionId)
    const settings = resolveSessionSettings(events)
    const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
    const recentTexts = floors
      .slice(-Math.max(12, config.writingSkillsScanMessages))
      .map(floor => stripMvuProtocolBlocks(floor.raw))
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

  return false
}
