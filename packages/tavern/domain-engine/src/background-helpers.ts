/**
 * Pure prompt, parsing, cast-discovery, and model-call helpers for background
 * settlement, candidate generation, and chapter summarization.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/background-helpers
 */

import type { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore, TavernCastMember, TavernCastState } from '@deepseek-ai/dsh-tavern-asset-library'
import { applyCastIncrementalPatch, type TavernCastIncrementalPatch } from './cast-profile.ts'
import type { ResolvedConfig } from './config.ts'
import { stripMvuProtocolBlocks } from './mvu-engine.ts'
import {
  findLatestAssistantFloor,
  getCachedSessionFold,
  isVisibleUserFloorSource,
  resolveFoldedFloorMessage,
  resolveSessionSettings,
} from './prompt-assembler.ts'

/** Concatenate all text blocks of a message. */
export function extractMessageText(blocks: readonly { readonly type: string; readonly text?: string }[]): string {
  return blocks.map(b => b.type === 'text' && typeof b.text === 'string' ? b.text : '').join('')
}

/** Parse the first JSON object in a loose model reply, tolerating code fences and prose. */
export function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return null
  try {
    const parsed: unknown = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    // A span between two braces is an object in every reply this reads; a JSON
    // array there would have to be produced by a model that answered with one.
    /* v8 ignore next -- the brace span of a reply parses to an object */
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    // A model reply that is not JSON at all is an ordinary outcome: the caller
    // falls back rather than failing the background task.
    return null
  }
}

/** Recent player/story floors shown as context to background model calls. */
export function buildRecentTranscriptSnippet(session: Session, config: ResolvedConfig): string {
  const { events, eventBySeq, folded } = getCachedSessionFold(session)
  const recentSeqs = folded.nodes.slice(-config.backgroundRecentMessages)
  const lines: string[] = []
  for (const seq of recentSeqs) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    const txt = extractMessageText(msg.content).trim()
    if (!txt) continue
    lines.push(`[${msg.role === 'user' ? 'Player' : 'Story'}]: ${txt.slice(0, config.backgroundMessageChars)}`)
  }
  return lines.join('\n\n')
}

/** Visible user/assistant story floors, with MVU protocol blocks stripped from assistant text. */
export function collectVisibleStoryFloors(
  session: Session,
): readonly { readonly seq: number; readonly text: string }[] {
  const { events, eventBySeq, folded } = getCachedSessionFold(session)
  const floors: { seq: number; text: string }[] = []
  for (const seq of folded.nodes) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined) continue
    if (msg.role !== 'assistant' && !(msg.role === 'user' && isVisibleUserFloorSource(msg.source.kind))) continue
    const rawText = extractMessageText(msg.content)
    const text = (msg.role === 'assistant' ? stripMvuProtocolBlocks(rawText) : rawText).trim()
    if (text === '') continue
    floors.push({ seq: Number(seq), text })
  }
  return floors
}

/** True when the target floor and its active swipe still represent the latest assistant floor. */
export function isFloorTargetStillCurrent(
  session: Session,
  targetSeq: SessionSeq,
  swipeIndex?: number,
): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- 落盘前复核目标楼层是否已被回溯或切换版本
  const latestEvents = session.snapshotEvents()
  const latestFloor = findLatestAssistantFloor(latestEvents)
  // A greeting at seq 0 is a real floor, so a zero target is reachable.
  if (targetSeq === 0) return latestFloor === null
  if (latestFloor === null || latestFloor.targetSeq !== targetSeq) return false
  if (swipeIndex !== undefined && latestFloor.swipeIndex !== swipeIndex) return false
  return true
}

/** Case/whitespace-insensitive key for cast name and alias matching. */
export function normalizeCastName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Guidance for incremental cast updates and, when enabled, recurring NPC discovery. */
export function buildCastUpdateGuidance(
  cast: readonly TavernCastMember[],
  options: {
    readonly allowDiscover?: boolean | undefined
    readonly remainingSlots?: number | undefined
    readonly userName?: string | undefined
  } = {},
): string {
  const catalog = cast.map(member => ({
    name: member.name,
    ...(member.aliases.length > 0 ? { aliases: member.aliases } : {}),
  }))
  const lines = [
    '本局已追踪人物（仅可更新以下人物，禁止新增未登记的路人档案）：',
    JSON.stringify(catalog),
    '如本轮剧情推进了人物状态，可额外返回可选字段 "castUpdates"：',
    '[{"name":"...","presentInScene":true,"relationshipStage":"...",'
    + '"currentState":{"mood":"...","location":"...","outfitOverride":"...","condition":"..."},'
    + '"milestone":"...","revealSecret":"..."}]',
    'name 必须是上述人物姓名或别名之一；无变化时可省略 castUpdates 或返回空数组。',
  ]
  const maxNew = Math.min(2, Math.max(0, options.remainingSlots ?? 0))
  if (options.allowDiscover === true && maxNew > 0) {
    lines.push(
      '如本场出现了有姓名且反复互动或关键行动的非玩家角色，可额外返回可选字段 "newCast"（最多 '
      + String(maxNew) + ' 位），格式：',
      '[{"name":"...","roleSummary":"...","personality":"...","relationshipStage":"...","presentInScene":true}]',
      `严禁把玩家本人（${options.userName ?? 'Traveler'}）或无名群众（路人、行人、众人、服务员、侍卫、crowd、passerby 等）写入 newCast；无合适人物时省略或返回空数组。`,
    )
  }
  return lines.join('\n')
}

/** Extract recognizable mood/location/outfit/condition fields from a cast update. */
export function parseCastState(raw: unknown): TavernCastState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const state: { -readonly [K in keyof TavernCastState]?: string } = {}
  for (const key of ['mood', 'location', 'outfitOverride', 'condition'] as const) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim() !== '') state[key] = value.trim()
  }
  return Object.keys(state).length > 0 ? state : undefined
}

/** Translate one raw cast update item into an incremental patch against an existing member. */
export function buildCastPatch(
  item: Record<string, unknown>,
  member: TavernCastMember,
  floor: number | undefined,
): TavernCastIncrementalPatch {
  const patch: {
    presentInScene?: boolean | undefined
    relationshipStage?: string | undefined
    currentState?: TavernCastState | undefined
    addMilestones?: { floor?: number | undefined; summary: string }[] | undefined
    upsertSecrets?: { text: string; revealed: boolean }[] | undefined
  } = {}
  if (typeof item['presentInScene'] === 'boolean') patch.presentInScene = item['presentInScene']
  if (typeof item['relationshipStage'] === 'string' && item['relationshipStage'].trim() !== '') {
    patch.relationshipStage = item['relationshipStage'].trim()
  }
  const currentState = parseCastState(item['currentState'])
  if (currentState !== undefined) patch.currentState = currentState
  const milestone = typeof item['milestone'] === 'string' ? item['milestone'].trim() : ''
  if (milestone !== '') {
    patch.addMilestones = [{ ...(floor !== undefined ? { floor } : {}), summary: milestone }]
  }
  const secret = typeof item['revealSecret'] === 'string' ? item['revealSecret'].trim() : ''
  if (secret !== '') {
    const existing = (member.secrets ?? []).find(s => normalizeCastName(s.text) === normalizeCastName(secret))
    patch.upsertSecrets = [{
      ...(existing !== undefined ? { id: existing.id } : {}),
      text: secret,
      revealed: true,
    }]
  }
  return patch
}

/** Parse the `candidates` array from a loose JSON model reply. */
export function parseCandidateList(rawList: unknown): readonly { readonly kind: 'action' | 'scene'; readonly text: string }[] {
  if (!Array.isArray(rawList)) return []
  return rawList
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    .map(item => ({
      kind: item['kind'] === 'scene' ? 'scene' as const : 'action' as const,
      text: typeof item['text'] === 'string' ? item['text'].trim() : '',
    }))
    .filter(item => item.text !== '')
}

/** Generic unnamed extras and the player's own name are never registered as cast sheets. */
const GENERIC_EXTRA_NAMES = new Set([
  '路人', '行人', '众人', '服务员', '侍卫', '群众', '游客', '顾客', '村民', '守卫', '士兵',
  'crowd', 'passerby', 'bystander', 'waiter', 'guard', 'stranger', 'npc', 'unknown',
])

function slugifyCastName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug !== '') return slug.slice(0, 40)
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return `npc-${hash.toString(36)}`
}

/** Parse and validate auto-discovered recurring NPCs from a settlement payload. */
export function parseAutoDiscoveredCast(
  rawNewCast: unknown,
  options: {
    readonly userName: string
    readonly cap: number
    readonly existingNames: ReadonlySet<string>
  },
): readonly TavernCastMember[] {
  if (!Array.isArray(rawNewCast) || options.cap <= 0) return []
  const userName = normalizeCastName(options.userName)
  const seen = new Set(options.existingNames)
  const discovered: TavernCastMember[] = []
  for (const item of rawNewCast) {
    if (discovered.length >= options.cap) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec['name'] === 'string' ? rec['name'].trim().slice(0, 80) : ''
    const key = normalizeCastName(name)
    if (name === '' || key === '' || userName !== '' && key === userName) continue
    if (GENERIC_EXTRA_NAMES.has(key) || GENERIC_EXTRA_NAMES.has(name.toLowerCase())) continue
    if (seen.has(key)) continue
    seen.add(key)
    const now = Date.now()
    discovered.push({
      id: `npc:${slugifyCastName(name)}`,
      sessionId: '',
      name,
      aliases: [],
      roleSummary: typeof rec['roleSummary'] === 'string' ? rec['roleSummary'].trim().slice(0, 240) : '',
      motivation: '',
      personality: typeof rec['personality'] === 'string' ? rec['personality'].trim().slice(0, 240) : '',
      appearance: '',
      outfit: '',
      speechStyle: '',
      relationships: '',
      presentInScene: rec['presentInScene'] === true,
      relationshipStage: typeof rec['relationshipStage'] === 'string'
        ? rec['relationshipStage'].trim().slice(0, 120)
        : '',
      updatedAt: now,
    })
  }
  return discovered
}

/**
 * Apply sparse incremental cast patches and register valid auto-discovered NPCs.
 *
 * Re-reads the cast immediately before merging so manual Studio edits made while
 * the background LLM was streaming are not overwritten.
 */
export async function applyBackgroundCastUpdates(options: {
  readonly assetStore: TavernAssetStore
  readonly sessionId: string
  readonly existingCast: readonly TavernCastMember[]
  readonly rawCastUpdates: readonly unknown[]
  readonly rawNewCast: unknown
  readonly floorNumber: number | undefined
  readonly userName: string
  readonly allowDiscover: boolean
  readonly maxAutoDiscovered: number
}): Promise<void> {
  const latestCast = [...(await options.assetStore.listCast(options.sessionId))]
  if (options.rawCastUpdates.length > 0) {
    for (const rawUpdate of options.rawCastUpdates) {
      if (rawUpdate === null || typeof rawUpdate !== 'object' || Array.isArray(rawUpdate)) continue
      const item = rawUpdate as Record<string, unknown>
      const name = typeof item['name'] === 'string' ? normalizeCastName(item['name']) : ''
      if (name === '') continue
      const matchIdx = latestCast.findIndex(candidate =>
        normalizeCastName(candidate.name) === name
        || candidate.aliases.some(alias => normalizeCastName(alias) === name),
      )
      if (matchIdx < 0) continue
      const member = latestCast[matchIdx]
      if (member === undefined) continue
      const merged = applyCastIncrementalPatch(member, buildCastPatch(item, member, options.floorNumber))
      latestCast[matchIdx] = merged
      await options.assetStore.upsertCastMember(options.sessionId, merged)
    }
  }

  if (!options.allowDiscover) return
  const remaining = Math.min(2, options.maxAutoDiscovered - latestCast.length)
  if (remaining <= 0) return
  const knownNames = new Set(latestCast.flatMap(m => [normalizeCastName(m.name), ...m.aliases.map(normalizeCastName)]))
  const discovered = parseAutoDiscoveredCast(options.rawNewCast, {
    userName: options.userName,
    cap: remaining,
    existingNames: knownNames,
  })
  for (const member of discovered) {
    await options.assetStore.upsertCastMember(options.sessionId, member)
  }
}

/** Cached least reasoning effort per `${provider}\0${model}` route, capped FIFO. */
const minEffortCache = new Map<string, ReasoningEffortId | null>()
const MIN_EFFORT_CACHE_LIMIT = 64

/** Clear the cached minimum reasoning efforts (for unit tests). */
export function clearBackgroundEffortCache(): void {
  minEffortCache.clear()
}

async function resolveMinReasoningEffort(
  ctx: Context,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<ReasoningEffortId | null> {
  const key = `${provider}\0${model}`
  if (minEffortCache.has(key)) return minEffortCache.get(key) ?? null
  let minEffort: ReasoningEffortId | null = null
  const llm = ctx.get('llm')
  if (typeof llm?.resolveModelInfo === 'function') {
    const info = await llm.resolveModelInfo(provider, model, signal).catch(() => undefined)
    // DSH orders `reasoning.efforts` from least to greatest effort, so the first
    // entry is the cheapest/off option for routine background tasks.
    minEffort = info?.reasoning?.efforts[0]?.id ?? null
  }
  if (minEffortCache.size >= MIN_EFFORT_CACHE_LIMIT) {
    const oldest = minEffortCache.keys().next().value
    if (oldest !== undefined) minEffortCache.delete(oldest)
  }
  minEffortCache.set(key, minEffort)
  return minEffort
}

/** Run one background model call, automatically requesting the route's least reasoning effort. */
export async function runBackgroundLlm(
  ctx: Context,
  session: Session,
  config: ResolvedConfig,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
): Promise<string> {
  // oxlint-disable-next-line typescript/no-deprecated -- 读取后台模型配置
  const settings = resolveSessionSettings(session.snapshotEvents())
  const selection = settings.backgroundModel
    ?? ctx.get('agents')?.get(session.id)?.model.current()
    ?? ctx.get('agentDefaultModel')?.currentSelection()
  if (selection === undefined || !selection.provider || !selection.model) {
    throw new Error('NO_DEFAULT_MODEL: 请先在模型设置中选择默认模型或配置后台模型。')
  }
  const llm = ctx.get('llm')
  if (llm === undefined) {
    throw new Error('NO_LLM_SERVICE: 后台模型服务尚未就绪。')
  }
  const minEffort = await resolveMinReasoningEffort(ctx, selection.provider, selection.model, signal)
  let text = ''
  for await (const chunk of llm.stream({
    provider: selection.provider,
    model: selection.model,
    messages: [
      createSystemMessage(systemPrompt),
      createUserMessage({ content: [{ type: 'text', text: userPrompt }], source: { kind: 'user' } }),
    ],
    maxTokens: config.backgroundSampling.maxTokens,
    temperature: config.backgroundSampling.temperature,
    ...(minEffort !== null ? { reasoningEffort: minEffort } : {}),
    // The prescreen is the only caller that passes a signal; the settlement and
    // candidate calls run without one and rely on `stop()` instead.
    /* v8 ignore next 3 -- only the prescreen passes a signal */
    ...(signal !== undefined ? { signal } : {}),
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text.trim()
}
