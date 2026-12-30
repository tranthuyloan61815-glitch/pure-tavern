/**
 * Pure prompt, parsing, cast-discovery, and model-call helpers for background
 * settlement, candidate generation, and chapter summarization.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/background-helpers
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore, TavernCastMember, TavernCastState, TavernMemoryEntry } from '@deepseek-ai/dsh-tavern-asset-library'
import { applyCastIncrementalPatch, type TavernCastIncrementalPatch } from './cast-profile.ts'
import type { ResolvedConfig } from './config.ts'
import { stripMvuProtocolBlocks } from './mvu-engine.ts'
import {
  findLatestAssistantRevision,
  getCachedSessionFold,
  isVisibleUserFloorSource,
  resolveFoldedFloorMessage,
  resolveSessionSettings,
  type CachedSessionSurface,
} from './session-state.ts'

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

interface StoryFloor {
  readonly seq: number
  readonly text: string
}

/** 提取玩家与助手的可见正文，剔除协议块与空楼层。 */
export function collectVisibleStoryFloors(session: Session): readonly StoryFloor[] {
  return storyFloorsFromSurface(getCachedSessionFold(session))
}

function storyFloorsFromSurface({ events, eventBySeq, folded }: CachedSessionSurface): readonly StoryFloor[] {
  const floors: StoryFloor[] = []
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

interface ChapterSource {
  readonly sourceLastSeq: number
  readonly sourceFingerprint: string
}

/**
 * 标记本章实际覆盖的正文，区分回滚后复用相同序号的另一段剧情。
 * @param floors - 已投影的可见楼层。
 * @param floorStart - 章节首楼，从 1 开始。
 * @param floorEnd - 章节末楼，含该楼。
 * @returns 末楼事件序号和本章正文指纹。
 */
export function chapterSource(floors: readonly StoryFloor[], floorStart: number, floorEnd: number): ChapterSource {
  const chapter = floors.slice(floorStart - 1, floorEnd)
  return {
    sourceLastSeq: chapter.at(-1)?.seq ?? -1,
    sourceFingerprint: createHash('sha256').update(JSON.stringify(chapter)).digest('hex'),
  }
}

/**
 * 旧摘要按楼层范围校验，新摘要同时核对来源。笔记与置顶记忆不受回滚影响。
 * @param memory - 资产库中的记忆条目。
 * @param floors - 当前可见楼层。
 * @param maxSeq - 当前日志的最大事件序号，空日志为 -1。
 * @returns 该记忆是否仍属于当前剧情。
 */
export function isChapterMemoryValidForFloors(
  memory: TavernMemoryEntry & Partial<ChapterSource>,
  floors: readonly StoryFloor[],
  maxSeq: number,
): boolean {
  if (memory.kind !== 'summary') return true
  const { floorStart, floorEnd, sourceLastSeq, sourceFingerprint } = memory
  if ((floorStart ?? 0) > floors.length || (floorEnd ?? 0) > floors.length) return false
  if (sourceLastSeq !== undefined && sourceLastSeq > maxSeq) return false
  if (sourceFingerprint === undefined) return true
  return floorStart !== undefined && floorEnd !== undefined
    && chapterSource(floors, floorStart, floorEnd).sourceFingerprint === sourceFingerprint
}

/**
 * 使用组装请求时的会话快照校验摘要，草稿和提示词裁剪都不改变楼层计数。
 * @param memories - 未分配预算的原始记忆。
 * @param surface - 本次请求使用的会话投影。
 * @returns 可用于提示词的记忆，不修改存储。
 */
export function filterValidMemoriesForSession(
  memories: readonly TavernMemoryEntry[],
  surface: CachedSessionSurface,
): readonly TavernMemoryEntry[] {
  if (!memories.some(memory => memory.kind === 'summary')) return memories
  const floors = storyFloorsFromSurface(surface)
  return memories.filter(memory => isChapterMemoryValidForFloors(memory, floors, surface.lastEvent?.seq ?? -1))
}

/** 仅当目标楼层、激活候选和正文修订仍与请求发起时一致时才允许落盘。 */
export function isFloorTargetStillCurrent(
  session: Session,
  targetSeq: SessionSeq,
  swipeIndex?: number,
  revisionSeq?: SessionSeq,
): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- 落盘前复核目标楼层是否已被回溯或切换版本
  const latestEvents = session.snapshotEvents()
  const latestFloor = findLatestAssistantRevision(latestEvents)
  if (latestFloor === null) return targetSeq === 0 && revisionSeq === undefined
  if (latestFloor.targetSeq !== targetSeq) return false
  if (swipeIndex !== undefined && latestFloor.swipeIndex !== swipeIndex) return false
  return revisionSeq === undefined || latestFloor.revisionSeq === revisionSeq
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

function slugifyCastName(normalizedName: string): string {
  const slug = normalizedName.replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-+|-+$/g, '')
  const hash = createHash('sha256').update(normalizedName).digest('hex').slice(0, 10)
  return slug ? `npc-${slug}-${hash}` : `npc-${hash}`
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
      id: slugifyCastName(key),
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
      const saved = await options.assetStore.patchCastMember(options.sessionId, member.id, current =>
        applyCastIncrementalPatch(current, buildCastPatch(item, current, options.floorNumber)),
      )
      if (saved !== null) latestCast[matchIdx] = saved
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

/** 由调用方持有，按提供方和模型缓存最低推理档位；null 表示模型没有推理档位。 */
export type BackgroundEffortCache = Map<string, ReasoningEffortId | null>

/** 每个后台执行器最多缓存的模型路由数，按首次写入顺序淘汰。 */
export const MIN_EFFORT_CACHE_LIMIT = 64

async function resolveMinReasoningEffort(
  ctx: Context,
  provider: string,
  model: string,
  signal?: AbortSignal,
  effortCache?: BackgroundEffortCache,
): Promise<ReasoningEffortId | null> {
  const key = `${provider}\0${model}`
  const cached = effortCache?.get(key)
  if (cached !== undefined) return cached
  const llm = ctx.get('llm')
  if (typeof llm?.resolveModelInfo !== 'function') return null
  const info = await llm.resolveModelInfo(provider, model, signal).catch(() => undefined)
  if (!info || signal?.aborted) return null
  // 能力查询成功但模型没有推理档位，才缓存空结果。
  const minEffort = info.reasoning?.efforts[0]?.id ?? null
  if (effortCache === undefined) return minEffort
  if (effortCache.size >= MIN_EFFORT_CACHE_LIMIT && !effortCache.has(key)) {
    const oldest = effortCache.keys().next().value
    if (oldest !== undefined) effortCache.delete(oldest)
  }
  effortCache.set(key, minEffort)
  return minEffort
}

/**
 * 使用所选模型的最低可用推理档位执行一次后台调用。
 * @param ctx - 提供模型服务的上下文。
 * @param session - 决定后台模型的会话。
 * @param config - 后台采样配置。
 * @param systemPrompt - 系统提示词。
 * @param userPrompt - 任务正文。
 * @param signal - 传入时可取消能力查询和生成，省略时不附加取消信号。
 * @param effortCache - 传入时复用成功的能力查询结果，省略时每次独立查询。
 * @returns 去除首尾空白的模型回复。
 */
export async function runBackgroundLlm(
  ctx: Context,
  session: Session,
  config: ResolvedConfig,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
  effortCache?: BackgroundEffortCache,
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
  const minEffort = await resolveMinReasoningEffort(ctx, selection.provider, selection.model, signal, effortCache)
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
    ...(signal !== undefined ? { signal } : {}),
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text.trim()
}
