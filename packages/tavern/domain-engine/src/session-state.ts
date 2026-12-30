/**
 * Pure session-event state resolvers, MVU projection & commit builders,
 * and runtime asset loaders used by the Pure Tavern prompt assembler and routes.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/session-state
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  foldSurface,
  tavernMessageProjections,
  type Session,
  type SessionEvent,
  type SessionSeq,
  type SurfaceFoldResult,
} from '@deepseek-ai/dsh-session'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type {
  TavernCardRecord,
  TavernPreset,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  applyMvuCommands,
  extractInitVar,
  extractInlineInitVar,
  toTavernVarMap,
  type MvuRejectedCommand,
} from './mvu-engine.ts'
import { mergeWorldInfoEntries } from './preset-engine.ts'
import type {
  MvuDiffEntry,
  TavernBackgroundTaskStatus,
  TavernCandidateItem,
  TavernPostureSnapshot,
  TavernSessionMvuProjection,
  TavernSessionSettings,
  TavernVarMap,
  TavernWorldTimedState,
} from './types.ts'

/** Concatenate all text blocks in a message. */
export function extractMessageText(message: Pick<Message, 'content'>): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Rough bilingual token estimate for Prompt Inspector diagnostics.
 *
 * CJK characters average ~0.75 tokens and other characters ~0.28 tokens;
 * a bare character count assumes ~3 characters per token.
 * @param textOrChars - Message text or a character count.
 * @returns Estimated token count rounded up.
 */
export function estimateTavernTokens(textOrChars: string | number): number {
  if (typeof textOrChars === 'number') return Math.ceil(textOrChars / 3)
  let cjk = 0
  let other = 0
  for (let i = 0; i < textOrChars.length; i++) {
    const code = textOrChars.charCodeAt(i)
    if (
      (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk * 0.75 + other * 0.28)
}

/** True when a user-role message is a visible human or imported story floor (excluding harness/trigger injections). */
export function isVisibleUserFloorSource(kind: string): boolean {
  return kind === 'user' || kind === 'tavern-import' || kind === 'tavern-edit'
}

/** Resolve active card binding event from session log (latest `tavern/card-bound`). */
export function findActiveCardBinding(events: readonly SessionEvent[]): SessionEvent<'tavern/card-bound'> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'tavern/card-bound') return event
  }
  return undefined
}

/** 从会话事件流中解析当前生效的玩家称呼（优先 `tavern/player-updated`，其次绑卡时设置）。 */
export function resolveSessionUserName(events: readonly SessionEvent[], fallback = 'Traveler'): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'tavern/player-updated' && event.data.userName.trim() !== '') {
      return event.data.userName.trim()
    }
    if (event?.type === 'tavern/card-bound' && typeof event.data.userName === 'string' && event.data.userName.trim() !== '') {
      return event.data.userName.trim()
    }
  }
  return fallback
}

/** 从会话事件流中读取最新持续导演指引（Guide）列表。 */
export function resolveSessionGuides(
  events: readonly SessionEvent[],
  enabledOnly = true,
): readonly { readonly id: string; readonly text: string; readonly enabled: boolean; readonly createdAt: number }[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'tavern/guide-updated') {
      return enabledOnly
        ? event.data.guides.filter(g => g.enabled && g.text.trim() !== '')
        : event.data.guides
    }
  }
  return []
}

/** 从会话事件流中读取纯酒馆开关与后台模型设置（默认开启完整提示词注入与自动候选项）。 */
export function resolveSessionSettings(events: readonly SessionEvent[]): TavernSessionSettings {
  let autoCandidates = true
  let mvuInjectMode: 'summary' | 'display-only' = 'summary'
  let promptMode: 'full' | 'high-freedom' | 'minimal' = 'full'
  let injectWorldInfo = true
  let injectPreset = true
  let injectPosture = true
  let injectGuides = true
  let injectWritingSkills: boolean | undefined
  let backgroundModel: { readonly provider: string; readonly model: string } | null | undefined
  for (const event of events) {
    if (event.type !== 'tavern/settings-updated') continue
    if (typeof event.data.autoCandidates === 'boolean') autoCandidates = event.data.autoCandidates
    if (event.data.mvuInjectMode === 'summary' || event.data.mvuInjectMode === 'display-only') {
      mvuInjectMode = event.data.mvuInjectMode
    }
    if (
      event.data.promptMode === 'full'
      || event.data.promptMode === 'high-freedom'
      || event.data.promptMode === 'minimal'
    ) {
      promptMode = event.data.promptMode
    }
    if (typeof event.data.injectWorldInfo === 'boolean') injectWorldInfo = event.data.injectWorldInfo
    if (typeof event.data.injectPreset === 'boolean') injectPreset = event.data.injectPreset
    if (typeof event.data.injectPosture === 'boolean') injectPosture = event.data.injectPosture
    if (typeof event.data.injectGuides === 'boolean') injectGuides = event.data.injectGuides
    if (typeof event.data.injectWritingSkills === 'boolean') injectWritingSkills = event.data.injectWritingSkills
    if (event.data.backgroundModel !== undefined) backgroundModel = event.data.backgroundModel
  }
  return {
    autoCandidates,
    mvuInjectMode,
    promptMode,
    injectWorldInfo,
    injectPreset,
    injectPosture,
    injectGuides,
    ...(injectWritingSkills !== undefined ? { injectWritingSkills } : {}),
    ...(backgroundModel !== undefined ? { backgroundModel } : {}),
  }
}

function isAssistantAppend(
  event: SessionEvent | undefined,
): event is SessionEvent<'assistant/message' | 'tavern/greeting'> & { surfaceOp: 'append' } {
  return (event?.type === 'assistant/message' || event?.type === 'tavern/greeting') && event.surfaceOp === 'append'
}

/** 只保留最后一层的各分支结算；切回原分支时恢复其最近一次结果。 */
class LatestAssistantState {
  revision?: { targetSeq: SessionSeq; swipeIndex: number; revisionSeq: SessionSeq; message: Message }
  private readonly postures = new Map<number | undefined, SessionEvent<'tavern/posture-updated'>['data']>()
  private readonly choices = new Map<number | undefined, SessionEvent<'tavern/candidates-ready'>['data']>()

  private matches(targetSeq?: SessionSeq): boolean {
    return !this.revision || targetSeq === undefined || targetSeq === this.revision.targetSeq
  }

  apply(event: SessionEvent): void {
    if (isAssistantAppend(event)) {
      this.postures.clear()
      this.choices.clear()
      const swipeIndex = event.type === 'tavern/greeting' ? event.data.greetingIndex : 0
      this.revision = { targetSeq: event.seq, swipeIndex, revisionSeq: event.seq, message: event.data.message }
      return
    }
    switch (event.type) {
      case 'tavern/posture-updated':
        if (this.matches(event.data.targetSeq)) this.postures.set(event.data.swipeIndex, event.data)
        break
      case 'tavern/candidates-ready':
        if (this.matches(event.data.targetSeq)) this.choices.set(event.data.swipeIndex, event.data)
        break
      case 'tavern/message-edited': {
        const { targetSeq, swipeIndex, message } = event.data
        const active = this.revision?.swipeIndex ?? 0
        if (!this.matches(targetSeq) || message.role !== 'assistant' || (swipeIndex !== undefined && swipeIndex !== active)) return
        this.revision = { targetSeq, swipeIndex: active, revisionSeq: event.seq, message }
        break
      }
      case 'tavern/swipe-added':
      case 'tavern/swipe-selected': {
        const { targetSeq, swipeIndex, message } = event.data
        if (!this.matches(targetSeq) || (event.type === 'tavern/swipe-added' && !event.data.activate)) return
        this.revision = { targetSeq, swipeIndex, revisionSeq: event.seq, message }
        break
      }
      default:
        break
    }
  }

  private active<T>(results: ReadonlyMap<number | undefined, T>): T | undefined {
    const swipe = this.revision?.swipeIndex ?? 0
    // 无分支标识的旧事件只能补全分支 0，不能覆盖明确归属的结果。
    return results.get(swipe) ?? (swipe === 0 ? results.get(undefined) : undefined)
  }

  get posture(): TavernPostureSnapshot | null { return this.active(this.postures) ?? null }
  get candidates() { return this.active(this.choices) }
}

function latestAssistantState(events: readonly SessionEvent[]): LatestAssistantState {
  const state = new LatestAssistantState()
  const start = events.findLastIndex(isAssistantAppend)
  for (let i = Math.max(0, start); i < events.length; i++) {
    const event = events[i]
    if (event) state.apply(event)
  }
  return state
}

/** 读取最新助手楼层当前分支的人物姿势。 */
export function resolveSessionPosture(events: readonly SessionEvent[]): TavernPostureSnapshot | null {
  return latestAssistantState(events).posture
}

/** 读取最新一轮行动候选项列表。 */
export function resolveSessionCandidates(events: readonly SessionEvent[]): {
  readonly targetSeq?: number | undefined
  readonly candidates: readonly TavernCandidateItem[]
  readonly guidance?: string | undefined
} {
  const data = latestAssistantState(events).candidates
  if (!data) return { candidates: [] }
  return {
    targetSeq: data.targetSeq,
    candidates: data.candidates,
    ...(data.guidance !== undefined ? { guidance: data.guidance } : {}),
  }
}

/** 读取最新后台任务状态（候选项 / 变量结算）。 */
export function resolveLatestBackgroundStatus(events: readonly SessionEvent[]): {
  readonly candidates?: TavernBackgroundTaskStatus | undefined
  readonly settlement?: TavernBackgroundTaskStatus | undefined
} {
  let candidates: TavernBackgroundTaskStatus | undefined
  let settlement: TavernBackgroundTaskStatus | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'tavern/background-status') continue
    if (event.data.task === 'candidates' && candidates === undefined) candidates = event.data
    if (event.data.task === 'settlement' && settlement === undefined) settlement = event.data
    if (candidates !== undefined && settlement !== undefined) break
  }
  return {
    ...(candidates !== undefined ? { candidates } : {}),
    ...(settlement !== undefined ? { settlement } : {}),
  }
}

/** 按会话 ID 与工作目录定位其所属的纯酒馆剧本档案。 */
export async function resolveScenarioForSession(
  workspaces: readonly Workspace[] | undefined,
  session: Pick<Session, 'id' | 'header'>,
  assetStore: TavernAssetStore,
): Promise<TavernScenarioProfile | null> {
  const ownerWorkspace = workspaces?.find(w => w.sessionIds.includes(session.id))
  if (ownerWorkspace !== undefined) {
    const scenario = await assetStore.getScenario(ownerWorkspace.id)
    if (scenario !== null) return scenario
  }
  if (session.header.cwd !== undefined) {
    return assetStore.getScenarioByDirectory(session.header.cwd)
  }
  return null
}

/**
 * Derive current MVU variables across `[initvar]` entries (merged global + card WI)
 * and durable `tavern/state-committed` events in `events`, stopping optionally before
 * `stopAtSeqExclusive` (or filtering out uncommitted state on regenerated branches).
 */
export function deriveSessionMvuProjection(
  events: readonly SessionEvent[],
  mergedWorldEntries: readonly TavernWorldInfoEntry[],
  options: { readonly stopAtSeqExclusive?: number; readonly targetSwipeMap?: ReadonlyMap<number, number> } = {},
): TavernSessionMvuProjection {
  const activeSwipes = new Map<number, number>()
  let greetingSeq: number | undefined
  let activeGreetingMessage: Message | undefined
  let limit = events.length
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (event === undefined) continue
    if (options.stopAtSeqExclusive !== undefined && event.seq >= options.stopAtSeqExclusive) {
      limit = i
      break
    }
    if (event.type === 'tavern/greeting') {
      activeSwipes.set(event.seq, event.data.greetingIndex)
      greetingSeq = event.seq
      activeGreetingMessage = event.data.message
    } else if (event.type === 'assistant/message') {
      activeSwipes.set(event.seq, 0)
    } else if (
      (event.type === 'tavern/swipe-added' && event.data.activate)
      || event.type === 'tavern/swipe-selected'
    ) {
      activeSwipes.set(event.data.targetSeq, event.data.swipeIndex)
      if (event.data.targetSeq === greetingSeq) activeGreetingMessage = event.data.message
    } else if (event.type === 'tavern/message-edited' && event.data.targetSeq === greetingSeq) {
      if (event.data.swipeIndex !== undefined && event.data.swipeIndex !== activeSwipes.get(event.data.targetSeq)) continue
      activeGreetingMessage = event.data.message
    }
  }
  if (options.targetSwipeMap) {
    for (const [k, v] of options.targetSwipeMap) activeSwipes.set(k, v)
  }

  // Every `tavern/state-committed` carries the full variable snapshot, so only the
  // latest matching active-branch commit needs to be cloned via `toTavernVarMap`.
  for (let i = limit - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'tavern/state-committed') continue
    if (event.data.swipeIndex !== undefined) {
      const selected = activeSwipes.get(event.data.targetSeq)
      if (selected !== undefined && selected !== event.data.swipeIndex) continue
    }
    return {
      variables: toTavernVarMap(event.data.variables),
      lastDiff: event.data.changes ?? [],
      summary: event.data.summary ?? '',
      targetSeq: event.data.targetSeq,
      swipeIndex: event.data.swipeIndex,
    }
  }

  const wiInit = extractInitVar(mergedWorldEntries)
  const greetingInit = activeGreetingMessage !== undefined
    ? extractInlineInitVar(extractMessageText(activeGreetingMessage))
    : null
  const initialVariables: TavernVarMap = wiInit !== null && greetingInit !== null
    ? { ...wiInit, ...greetingInit }
    : (greetingInit ?? wiInit ?? {})

  return {
    variables: initialVariables,
    lastDiff: [],
    summary: '',
    targetSeq: undefined,
    swipeIndex: undefined,
  }
}

/** Result payload produced by MVU commit builders when at least one change applied. */
export interface ComputedMvuCommit {
  readonly nextVariables: TavernVarMap
  readonly summary: string
  readonly changes: readonly MvuDiffEntry[]
  readonly swipeIndex: number
  readonly rejected: readonly MvuRejectedCommand[]
}

function buildMvuCommitFromVariables(
  currentVariables: TavernVarMap,
  swipeIndex: number,
  commands: readonly { readonly op: 'set' | 'add' | 'assign' | 'insert' | 'remove'; readonly path: string; readonly value?: unknown }[],
): ComputedMvuCommit | null {
  const applied = applyMvuCommands(currentVariables, commands)
  if (applied.changes.length === 0) return null
  const summary = applied.changes
    .slice(0, 6)
    .map(c => c.kind === 'remove' ? `-${c.path}` : `${c.path}=${JSON.stringify(c.after)}`)
    .join(', ')
  return {
    nextVariables: applied.nextState,
    summary,
    changes: applied.changes,
    swipeIndex,
    rejected: applied.rejected,
  }
}

/**
 * Compute a commit for variable assignments a macro performed during assembly.
 *
 * Unlike {@link computeNextMvuCommit}, this reads the whole current state: a
 * macro assignment lands after whatever commits already exist for the anchor
 * floor, so truncating at that floor would drop variables the assignment never
 * touched.
 * @param events - Full session event log.
 * @param mergedWorldEntries - World Info entries supplying `[initvar]` defaults.
 * @param swipeIndex - Active swipe index recorded on the commit.
 * @param commands - Mutations the macro run produced.
 * @returns The commit to append, or `null` when no command applied.
 */
export function computeMacroVarOpsCommit(
  events: readonly SessionEvent[],
  mergedWorldEntries: readonly TavernWorldInfoEntry[],
  swipeIndex: number,
  commands: readonly { readonly op: 'set' | 'add' | 'assign' | 'insert' | 'remove'; readonly path: string; readonly value?: unknown }[],
): ComputedMvuCommit | null {
  if (commands.length === 0) return null
  const current = deriveSessionMvuProjection(events, mergedWorldEntries)
  return buildMvuCommitFromVariables(current.variables, swipeIndex, commands)
}

/**
 * Helper converting committed diffs when storing `tavern/state-committed`.
 *
 * `swipeIndex` is returned alongside the commit so the caller records the same
 * branch this projection was computed against; passing it separately let the
 * two disagree.
 * @param events - Full session event log.
 * @param mergedWorldEntries - World Info entries supplying `[initvar]` defaults.
 * @param floorSeq - Target floor sequence number this commit belongs to.
 * @param swipeIndex - Active swipe index of that floor.
 * @param commands - Parsed inline MVU commands for the floor.
 * @returns The commit to append, or `null` when no command applied.
 */
export function computeNextMvuCommit(
  events: readonly SessionEvent[],
  mergedWorldEntries: readonly TavernWorldInfoEntry[],
  floorSeq: number,
  swipeIndex: number,
  commands: readonly { readonly op: 'set' | 'add' | 'assign' | 'insert' | 'remove'; readonly path: string; readonly value?: unknown }[],
): ComputedMvuCommit | null {
  if (commands.length === 0) return null
  const current = deriveSessionMvuProjection(events, mergedWorldEntries, { stopAtSeqExclusive: floorSeq })
  return buildMvuCommitFromVariables(current.variables, swipeIndex, commands)
}

/** Resolved active preset, scenario & card context used by request assembly and sampling waterfalls. */
export interface ActiveTavernRuntimeAssets {
  readonly boundEvent: SessionEvent<'tavern/card-bound'> | undefined
  readonly card: TavernCardRecord | null
  readonly preset: TavernPreset
  readonly scenario: TavernScenarioProfile | null
  readonly mergedWorldEntries: readonly TavernWorldInfoEntry[]
  readonly rules: readonly TavernRegexRule[]
  readonly userName: string
}

/** Load card, scenario, preset, merged global+scenario+card World Info, and regex rules for a session. */
export async function resolveSessionTavernAssets(
  events: readonly SessionEvent[],
  assetStore: TavernAssetStore,
  scenario: TavernScenarioProfile | null = null,
): Promise<ActiveTavernRuntimeAssets> {
  const boundEvent = findActiveCardBinding(events)
  const [card, preset, globalWi, scenarioWi, scopedRegex] = await Promise.all([
    boundEvent !== undefined ? assetStore.getCard(boundEvent.data.cardId) : Promise.resolve(null),
    assetStore.getPreset(boundEvent?.data.presetId ?? scenario?.defaultPresetId),
    assetStore.listEnabledGlobalWorldEntries(),
    scenario !== null && scenario.worldInfoIds.length > 0
      ? assetStore.listWorldEntriesByBookIds(scenario.worldInfoIds)
      : Promise.resolve([]),
    assetStore.listRegexRules(boundEvent?.data.cardId, scenario?.regexIds),
  ])
  const cardWi = card?.worldInfoEntries ?? []
  const mergedWorldEntries = mergeWorldInfoEntries([...globalWi, ...scenarioWi], cardWi)
  const rules = [...scopedRegex, ...(card?.embeddedRegex ?? [])]

  return {
    boundEvent,
    card,
    preset,
    scenario,
    mergedWorldEntries,
    rules,
    userName: resolveSessionUserName(events),
  }
}

/**
 * Rebuild the World Info sticky/cooldown state from the latest durable snapshot.
 *
 * Timed windows decide which entries reach the model, so they are logged rather
 * than held in process memory: a restart then activates the same entries a replay
 * of the same log would.
 * @param events - Full session event log.
 * @returns The most recent timed state, or `undefined` before the first evaluation.
 */
export function resolveWorldTimedState(events: readonly SessionEvent[]): TavernWorldTimedState | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'tavern/world-timed-state') {
      return { turn: event.data.turn, entries: event.data.entries }
    }
  }
  return undefined
}

/**
 * Collect session-scoped assembly state in one linear pass over `events`
 * instead of scanning the full log separately for settings, timed state,
 * completed turns, guides, and posture.
 */
export function scanSessionAssemblyState(events: readonly SessionEvent[]): {
  readonly settings: TavernSessionSettings
  readonly prevTimed: TavernWorldTimedState | undefined
  readonly completedAssistantTurns: number
  readonly latestGuides: readonly { readonly id: string; readonly text: string; readonly enabled: boolean; readonly createdAt: number }[]
  readonly posture: TavernPostureSnapshot | null
} {
  let autoCandidates = true
  let mvuInjectMode: 'summary' | 'display-only' = 'summary'
  let promptMode: 'full' | 'high-freedom' | 'minimal' = 'full'
  let injectWorldInfo = true
  let injectPreset = true
  let injectPosture = true
  let injectGuides = true
  let injectWritingSkills: boolean | undefined
  let backgroundModel: { readonly provider: string; readonly model: string } | null | undefined
  let prevTimed: TavernWorldTimedState | undefined
  let completedAssistantTurns = 0
  let latestGuides: readonly { readonly id: string; readonly text: string; readonly enabled: boolean; readonly createdAt: number }[] = []
  const assistant = new LatestAssistantState()

  for (const event of events) {
    assistant.apply(event)
    switch (event.type) {
      case 'tavern/settings-updated':
        if (typeof event.data.autoCandidates === 'boolean') autoCandidates = event.data.autoCandidates
        if (event.data.mvuInjectMode === 'summary' || event.data.mvuInjectMode === 'display-only') {
          mvuInjectMode = event.data.mvuInjectMode
        }
        if (
          event.data.promptMode === 'full'
          || event.data.promptMode === 'high-freedom'
          || event.data.promptMode === 'minimal'
        ) {
          promptMode = event.data.promptMode
        }
        if (typeof event.data.injectWorldInfo === 'boolean') injectWorldInfo = event.data.injectWorldInfo
        if (typeof event.data.injectPreset === 'boolean') injectPreset = event.data.injectPreset
        if (typeof event.data.injectPosture === 'boolean') injectPosture = event.data.injectPosture
        if (typeof event.data.injectGuides === 'boolean') injectGuides = event.data.injectGuides
        if (typeof event.data.injectWritingSkills === 'boolean') injectWritingSkills = event.data.injectWritingSkills
        if (event.data.backgroundModel !== undefined) backgroundModel = event.data.backgroundModel
        break
      case 'tavern/world-timed-state':
        prevTimed = { turn: event.data.turn, entries: event.data.entries }
        break
      case 'assistant/message':
        if (event.surfaceOp === 'append') completedAssistantTurns += 1
        break
      case 'tavern/guide-updated':
        latestGuides = event.data.guides
        break
      default:
        break
    }
  }

  return {
    settings: {
      autoCandidates,
      mvuInjectMode,
      promptMode,
      injectWorldInfo,
      injectPreset,
      injectPosture,
      injectGuides,
      ...(injectWritingSkills !== undefined ? { injectWritingSkills } : {}),
      ...(backgroundModel !== undefined ? { backgroundModel } : {}),
    },
    prevTimed,
    completedAssistantTurns,
    latestGuides,
    posture: assistant.posture,
  }
}
interface AssistantFloor {
  readonly targetSeq: SessionSeq
  readonly swipeIndex: number
  readonly text: string
}

/**
 * 读取最后一次改变激活正文的事件；未激活候选的新增或编辑不改变当前版本。
 * @param events - 按写入顺序排列的会话日志。
 * @returns 当前楼层、候选及其修订序号，无正文时返回 null。
 */
export function findLatestAssistantRevision(
  events: readonly SessionEvent[],
): (AssistantFloor & { readonly revisionSeq: SessionSeq }) | null {
  const latest = latestAssistantState(events).revision
  if (!latest) return null
  const { message, ...floor } = latest
  return { ...floor, text: extractMessageText(message) }
}

/**
 * 读取当前助手或开场白楼层的激活正文。
 * @param events - 会话日志。
 * @returns 原始楼层序号、激活候选和正文，无楼层时返回 null。
 */
export function findLatestAssistantFloor(events: readonly SessionEvent[]): AssistantFloor | null {
  const floor = findLatestAssistantRevision(events)
  if (!floor) return null
  const { targetSeq, swipeIndex, text } = floor
  return { targetSeq, swipeIndex, text }
}

/**
 * Build an O(1) sequence-number lookup table for repeated floor resolutions.
 * @param events - Session events to index by `seq`.
 * @returns Map from sequence number to the latest event carrying that sequence number.
 */
export function indexEventsBySeq(events: readonly SessionEvent[]): Map<SessionSeq, SessionEvent> {
  const map = new Map<SessionSeq, SessionEvent>()
  for (const event of events) map.set(event.seq, event)
  return map
}

/**
 * 从 foldSurface 结果中解析指定 seq 对应的消息（兼容酒馆投影消息与标准 user/assistant 消息）。
 * @param events - Source session events, searched when `eventBySeq` is omitted.
 * @param folded - Surface fold result whose projected messages take precedence.
 * @param seq - Surface node sequence number to resolve.
 * @param eventBySeq - Optional precomputed sequence lookup table to avoid linear scans.
 * @returns Projected or derived message for `seq`, or `undefined` when not found.
 */
export function resolveFoldedFloorMessage(
  events: readonly SessionEvent[],
  folded: SurfaceFoldResult,
  seq: SessionSeq,
  eventBySeq?: ReadonlyMap<SessionSeq, SessionEvent>,
): Message | undefined {
  const projected = folded.projectedMessages.get(seq)
  /* v8 ignore next -- a caller that found no projection falls through */
  if (projected !== undefined) return projected
  const ev = eventBySeq !== undefined ? eventBySeq.get(seq) : events.find(item => item.seq === seq)
  return ev !== undefined ? (deriveEventMessage(ev) ?? undefined) : undefined
}

/** Cached surface fold keyed by the owning `Session` object. */
export interface CachedSessionSurface {
  readonly length: number
  readonly lastEvent: SessionEvent | undefined
  readonly events: readonly SessionEvent[]
  readonly eventBySeq: ReadonlyMap<SessionSeq, SessionEvent>
  readonly folded: SurfaceFoldResult
  /** 只在组装提示词时计算；同一快照的预览和多步请求共用结果。 */
  readonly assemblyState: ReturnType<typeof scanSessionAssemblyState>
}

const sessionFoldCache = new WeakMap<Pick<Session, 'snapshotEvents'>, CachedSessionSurface>()

/**
 * 复用同一会话的不可变快照。若读取器重新分配了数组，必须逐项核对事件引用，
 * 避免等长重写保留尾事件时误用旧的候选正文或设置。
 * @param session - 当前会话。
 * @returns 提示词组装和状态面板共享的事件、序号索引及折叠结果。
 */
export function getCachedSessionFold(session: Pick<Session, 'snapshotEvents'>): CachedSessionSurface {
  // oxlint-disable-next-line typescript/no-deprecated
  const snapshot = session.snapshotEvents()
  const events = Object.isFrozen(snapshot) ? snapshot : Object.freeze([...snapshot])
  const lastEvent = events.at(-1)
  const hit = sessionFoldCache.get(session)
  if (hit !== undefined && hit.length === events.length && hit.lastEvent === lastEvent) {
    if (hit.events === events || events.every((event, i) => event === hit.events[i])) return hit
  }
  let assemblyState: ReturnType<typeof scanSessionAssemblyState> | undefined
  const entry: CachedSessionSurface = {
    length: events.length,
    lastEvent,
    events,
    eventBySeq: indexEventsBySeq(events),
    folded: foldSurface(events, [...tavernMessageProjections]),
    get assemblyState() {
      return assemblyState ??= scanSessionAssemblyState(events)
    },
  }
  sessionFoldCache.set(session, entry)
  return entry
}
