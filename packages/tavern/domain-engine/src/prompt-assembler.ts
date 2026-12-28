/**
 * Dynamic SillyTavern outbound prompt assembly (`agent/assemble-request`) and MVU
 * projection derivation from durable DSH session logs + global/card assets.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/prompt-assembler
 */

import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  freezeMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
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
import {
  TAVERN_PROMPT_PLACEMENT,
  type TavernCardRecord,
  type TavernPreset,
  type TavernRegexRule,
  type TavernScenarioProfile,
  type TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { formatIncrementalCastPrompt } from './cast-profile.ts'
import { buildGroupCastPromptBlock, selectNextGroupSpeaker } from './group-chat.ts'
import { getOrBuildBm25Index, type Bm25FloorDocument } from './history-bm25.ts'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { ResolvedConfig } from './config.ts'
import { expandDynamicMacros } from './macro-slash.ts'
import {
  applyMvuCommands,
  extractInitVar,
  extractInlineInitVar,
  extractMvuUpdateRules,
  stripMvuProtocolBlocks,
  toTavernVarMap,
  type MvuRejectedCommand,
} from './mvu-engine.ts'
import {
  compilePresetSegments,
  evaluateNarrativeDamper,
  extractPresetSamplingOverrides,
  mergeWorldInfoEntries,
} from './preset-engine.ts'
import { applyTavernRegex } from './regex-engine.ts'
import {
  applyHistoryTokenBudget,
  applyMemoriesBudget,
  applyWorldInfoBudget,
  buildBudgetSummary,
  computeAvailableInputTokens,
  shouldInjectAuthorsNote,
} from './prompt-budget.ts'
import { evaluateWritingSkills, mergeWithBuiltinWritingSkills } from './writing-skills.ts'
import type {
  MvuCommand,
  MvuDiffEntry,
  TavernBackgroundTaskStatus,
  TavernCandidateItem,
  TavernPostureSnapshot,
  TavernPromptBudgetSummary,
  TavernPromptPreview,
  TavernPromptPreviewMessage,
  TavernSessionMvuProjection,
  TavernSessionSettings,
  TavernVarMap,
  TavernWorldTimedState,
  TavernWritingSkillActivationDetail,
  WorldInfoActivationDetail,
} from './types.ts'
import { evaluateWorldInfo } from './world-info.ts'

/** Settlement shape matching `@deepseek-ai/dsh-agent` `'agent/assemble-request'` payload. */
export type TavernStepSettlementLike =
  | { readonly kind: 'append' }
  | { readonly kind: 'swipe'; readonly targetSeq: SessionSeq; readonly swipeIndex: number; readonly guidance?: string }
  | { readonly kind: 'continue'; readonly targetSeq: SessionSeq; readonly swipeIndex?: number }

function extractMessageText(message: Pick<Message, 'content'>): string {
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

/**
 * Build one user-role story instruction. Post-history preset slots, card
 * instructions, the MVU summary, narrative damper, regenerate or continue
 * notes, and World Info entries authored with role `system` at a depth all use
 * this role because several chat gateways (for example WorkBuddy/Tencent)
 * only accept one leading system message and turn any later system-role
 * instruction into an upstream content refusal.
 */
function createStoryInstructionMessage(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** True when a user-role message is a visible human or imported story floor (excluding harness/trigger injections). */
export function isVisibleUserFloorSource(kind: string): boolean {
  return kind === 'user' || kind === 'tavern-import'
}

/** A roleplay turn: user or assistant prose, excluding harness-injected context snapshots. */
function isRoleplayTurn(message: Message): message is Message & { readonly role: 'user' | 'assistant' } {
  if (message.role === 'assistant') return true
  if (message.role !== 'user') return false
  const kind: string = message.source.kind
  return kind !== 'runtime-context' && kind !== 'time-context'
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

/** 读取最新有效的人物姿势快照。 */
export function resolveSessionPosture(events: readonly SessionEvent[]): TavernPostureSnapshot | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'tavern/posture-updated') {
      return event.data
    }
  }
  return null
}

/** 读取最新一轮行动候选项列表。 */
export function resolveSessionCandidates(events: readonly SessionEvent[]): {
  readonly targetSeq?: number | undefined
  readonly candidates: readonly TavernCandidateItem[]
  readonly guidance?: string | undefined
} {
  for (let i = events.length - 1; i >= 0; i--) {
    // A session log is dense; the optional chain guards a sparse array.
    /* v8 ignore next -- a dense log has no hole */
    const event = events[i]
    /* v8 ignore next -- the loop bounds `i` below a dense array's length */
    if (event?.type === 'tavern/candidates-ready') {
      return {
        targetSeq: event.data.targetSeq,
        candidates: event.data.candidates,
        ...(event.data.guidance !== undefined ? { guidance: event.data.guidance } : {}),
      }
    }
  }
  return { candidates: [] }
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
 * `stopBeforeTargetSeq` (or filtering out uncommitted state on regenerated branches).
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

/** Build effective surface message sequence strictly before or through a settlement target. */
function buildSlicedTranscript(
  events: readonly SessionEvent[],
  settlement: TavernStepSettlementLike | undefined,
): { readonly messages: readonly Message[]; readonly regenerationNote?: string; readonly continueTarget?: Message } {
  if (settlement?.kind === 'swipe') {
    const targetSeq = settlement.targetSeq
    const prefixEvents = events.filter(e => e.seq < targetSeq)
    const prefixBySeq = indexEventsBySeq(prefixEvents)
    const folded = foldSurface(prefixEvents, [...tavernMessageProjections])
    const msgs: Message[] = []
    for (const seq of folded.nodes) {
      const projected = resolveFoldedFloorMessage(prefixEvents, folded, seq, prefixBySeq)
      // A fold node without a projected message is skipped, so a filtered floor
      // cannot reach the history.
      /* v8 ignore next -- every folded node of a swipe prefix projects */
      if (projected !== undefined) msgs.push(projected)
    }
    const targetEvent = events.find(e => e.seq === targetSeq)
    const guidance = settlement.guidance?.trim()
    let note: string
    if (guidance) {
      const throughEvents = events.filter(e => e.seq <= targetSeq)
      const throughFolded = foldSurface(throughEvents, [...tavernMessageProjections])
      const fallbackMsg = targetEvent !== undefined && (targetEvent.type === 'assistant/message' || targetEvent.type === 'tavern/greeting')
        ? targetEvent.data.message
        : undefined
      const currentDraft = resolveFoldedFloorMessage(throughEvents, throughFolded, targetSeq) ?? fallbackMsg
      const draftText = currentDraft !== undefined ? extractMessageText(currentDraft).trim() : ''
      note = draftText
        ? `[Current Draft to Revise]\n${draftText}\n\n[Revision Guidance]\n${guidance}\nRevise the current draft above according to the user's guidance while preserving continuity with the conversation.`
        : `[Regenerate Response Guidance]\n${guidance}\nGenerate an alternative response following the user's guidance above.`
    } else {
      note = targetEvent?.type === 'tavern/greeting'
        ? '[Generate an alternative opening scene greeting matching the character profile and scenario.]'
        : '[Regenerate a fresh alternative response continuing naturally from the above conversation.]'
    }
    return { messages: msgs, regenerationNote: note }
  }

  if (settlement?.kind === 'continue') {
    const targetSeq = settlement.targetSeq
    const prefixEvents = events.filter(e => e.seq <= targetSeq)
    const prefixBySeq = indexEventsBySeq(prefixEvents)
    const folded = foldSurface(prefixEvents, [...tavernMessageProjections])
    const msgs: Message[] = []
    let targetMessage: Message | undefined
    for (const seq of folded.nodes) {
      const projected = resolveFoldedFloorMessage(prefixEvents, folded, seq, prefixBySeq)
      /* v8 ignore next -- every folded node of a continue prefix projects */
      if (projected !== undefined) {
        msgs.push(projected)
        if (seq === targetSeq) targetMessage = projected
      }
    }
    return {
      messages: msgs,
      ...(targetMessage !== undefined ? { continueTarget: targetMessage } : {}),
    }
  }

  const eventBySeq = indexEventsBySeq(events)
  const folded = foldSurface(events, [...tavernMessageProjections])
  const msgs: Message[] = []
  for (const seq of folded.nodes) {
    const projected = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    /* v8 ignore next -- every folded node of the full log projects */
    if (projected !== undefined) msgs.push(projected)
  }
  return { messages: msgs }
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

/** What an assembly hands its caller when macros assigned variables. */
export interface MacroVarOpsCommit {
  /** The mutations, in the order the macros produced them. */
  readonly ops: readonly MvuCommand[]
  /** The event log this assembly resolved against. */
  readonly events: readonly SessionEvent[]
  /** Merged World Info entries supplying `[initvar]` defaults for the commit. */
  readonly mergedWorldEntries: readonly TavernWorldInfoEntry[]
  /** Character name the assembly used, for the commit summary. */
  readonly charName: string
}

/**
 * Collect session-scoped assembly state in one linear pass over `events`
 * instead of scanning the full log separately for settings, timed state,
 * completed turns, guides, and posture.
 */
function scanSessionAssemblyState(events: readonly SessionEvent[]): {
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
  let posture: TavernPostureSnapshot | null = null

  for (const event of events) {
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
      case 'tavern/posture-updated':
        posture = event.data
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
    posture,
  }
}

/** Diagnostic snapshot emitted by `assembleTavernMessages` without duplicating asset/WI resolution. */
export interface TavernAssemblyDiagnostic {
  readonly assets: ActiveTavernRuntimeAssets
  readonly settings: TavernSessionSettings
  readonly activatedWorldInfoIds: readonly string[]
  readonly activatedWorldInfoDetails: readonly WorldInfoActivationDetail[]
  readonly activatedWritingSkillIds: readonly string[]
  readonly activatedWritingSkillDetails: readonly TavernWritingSkillActivationDetail[]
  readonly activeCastIds: readonly string[]
  readonly recalledFloorNumbers: readonly number[]
  readonly groupSpeakerCardId?: string | undefined
  readonly groupSpeakerName?: string | undefined
  readonly worldInfoChars: number
  readonly castChars: number
  readonly writingSkillsChars: number
  readonly memoriesChars: number
  readonly historyChars: number
  readonly userProfileChars: number
  readonly cardSystemChars: number
  readonly mesExampleChars: number
  readonly postHistoryChars: number
  readonly damperTriggered: boolean
  readonly authorsNoteInjected: boolean
  readonly estimatedTokens?: number | undefined
  readonly budgetSummary?: TavernPromptBudgetSummary | undefined
}

/** Assemble full dynamic Pure Tavern messages for `agent/assemble-request`. */
export async function assembleTavernMessages(opts: {
  readonly session: Session
  readonly baseMessages: readonly Message[]
  readonly settlement?: TavernStepSettlementLike | undefined
  readonly assetStore: TavernAssetStore
  readonly config: ResolvedConfig
  readonly scenario?: TavernScenarioProfile | null | undefined
  /**
   * Receives the variable assignments macros performed, together with the event
   * log and merged World Info this assembly resolved against, so the caller can
   * commit without re-reading state that may have moved on.
   */
  readonly onVarOps?: ((commit: MacroVarOpsCommit) => void) | undefined
  readonly onTimedState?: ((state: TavernWorldTimedState, prevState?: TavernWorldTimedState) => void) | undefined
  readonly onGroupSpeakerSelected?: ((selection: {
    readonly speakerCardId: string
    readonly usedManualOverride: boolean
  }) => void) | undefined
  readonly onDiagnostic?: ((diag: TavernAssemblyDiagnostic) => void) | undefined
  readonly prescreenWorldInfo?: (
    entries: readonly TavernWorldInfoEntry[],
    recentTexts: readonly string[],
  ) => Promise<readonly string[] | null>
}): Promise<readonly Message[]> {
  // oxlint-disable-next-line typescript/no-deprecated -- 完整回放当前前缀构造动态提示词
  const events = opts.session.snapshotEvents()
  const assets = await resolveSessionTavernAssets(events, opts.assetStore, opts.scenario ?? null)
  const { boundEvent, card, preset, scenario, mergedWorldEntries, rules, userName } = assets

  const hasBound = boundEvent !== undefined
  const charName = card?.name ?? boundEvent?.data.cardName ?? scenario?.title ?? 'Character'
  // Variable assignments inside macros (`{{.counter++}}`) collect here for the
  // caller to commit as a session event; the derived snapshot stays untouched.
  const macroVarOps: MvuCommand[] = []

  // Preserve non-tavern behavior seamlessly when neither card nor scenario is bound.
  if (!hasBound && scenario === null) {
    return opts.baseMessages
  }

  // A settlement target slices the log by the events that precede it; otherwise the
  // base messages are the whole derived surface. System messages stay: they are
  // committed conversation history, and another plugin's system contribution must
  // not disappear from a roleplay request.
  const sliced = opts.settlement !== undefined
    ? buildSlicedTranscript(events, opts.settlement)
    : { messages: opts.baseMessages }

  // Partition the transcript and extract recent texts in one pass instead of
  // multiple filter/map loops over long conversations.
  const rawTranscript: (Message & { readonly role: 'user' | 'assistant' })[] = []
  const recentTexts: string[] = []
  const inheritedSystemMessages: Message[] = []
  for (const msg of sliced.messages) {
    if (isRoleplayTurn(msg)) {
      rawTranscript.push(msg)
      recentTexts.push(extractMessageText(msg))
    } else if (msg.role === 'system' || msg.role === 'developer') {
      inheritedSystemMessages.push(msg)
    }
  }

  const scanned = scanSessionAssemblyState(events)
  const sessionSettings = scanned.settings
  const isMinimal = sessionSettings.promptMode === 'minimal'
  const effectiveWorldInfo = !isMinimal && sessionSettings.injectWorldInfo
  const effectivePreset = !isMinimal && sessionSettings.injectPreset
  const effectivePosture = !isMinimal && sessionSettings.injectPosture
  const effectiveGuides = !isMinimal && sessionSettings.injectGuides
  const effectiveWritingSkills = !isMinimal && sessionSettings.injectWritingSkills !== false
  const effectiveMvu = sessionSettings.promptMode === 'full' && sessionSettings.mvuInjectMode !== 'display-only'
  const effectiveMemoryCast = !isMinimal

  const prevTimed = scanned.prevTimed
  let candidateWorldEntries = effectiveWorldInfo ? mergedWorldEntries : []
  if (effectiveWorldInfo && candidateWorldEntries.length > opts.config.prescreenThreshold && opts.prescreenWorldInfo !== undefined) {
    const keptIds = await opts.prescreenWorldInfo(candidateWorldEntries, recentTexts)
    if (keptIds !== null && keptIds.length > 0) {
      const keptSet = new Set(keptIds)
      candidateWorldEntries = candidateWorldEntries.filter(e => e.constant || keptSet.has(e.id))
    }
  }
  const completedAssistantTurns = scanned.completedAssistantTurns
  const [scriptBlock, frozenProfile, rawMemories, cast, storedWritingSkills, sessionConfig] = await Promise.all([
    !isMinimal
      ? (scenario?.scriptId
        ? opts.assetStore.buildScriptPromptBlockById(scenario.scriptId)
        : boundEvent !== undefined
          ? opts.assetStore.buildScriptPromptBlock(boundEvent.data.cardId)
          : Promise.resolve(''))
      : Promise.resolve(''),
    !isMinimal ? opts.assetStore.getSessionUserProfile(opts.session.id) : Promise.resolve(null),
    effectiveMemoryCast ? opts.assetStore.listMemories(opts.session.id) : Promise.resolve([]),
    effectiveMemoryCast ? opts.assetStore.listCast(opts.session.id) : Promise.resolve([]),
    !isMinimal && typeof opts.assetStore.listWritingSkills === 'function'
      ? opts.assetStore.listWritingSkills()
      : Promise.resolve([]),
    typeof opts.assetStore.getSessionConfig === 'function'
      ? opts.assetStore.getSessionConfig(opts.session.id)
      : Promise.resolve(null),
  ])

  const contextBudget = !isMinimal ? sessionConfig?.contextBudget : undefined
  const availableInputTokens = computeAvailableInputTokens(contextBudget)
  let wi = evaluateWorldInfo({
    entries: candidateWorldEntries,
    messages: recentTexts,
    // The asset store fills both fields when a preset omits them, so the
    // fallbacks guard a preset built by hand.
    // A preset written by hand can omit both fields, so the fallbacks apply.
    scanDepth: preset.wiScanDepth ?? opts.config.defaultScanDepth,
    recursive: preset.wiRecursive ?? true,
    charName,
    userName,
    timedState: prevTimed,
    // One turn may assemble several times — once per tool-call step — so the
    // windows count completed floors rather than evaluations. Counting
    // evaluations burned a sticky or cooldown window per step.
    turn: completedAssistantTurns,
    config: opts.config,
  })
  let droppedWorldInfoIds: readonly string[] = []
  if (availableInputTokens > 0 && contextBudget !== undefined && wi.activatedIds.length > 0) {
    const wiBudgetTokens = Math.max(64, Math.floor(availableInputTokens * contextBudget.worldInfoBudgetRatio))
    const activeSet = new Set(wi.activatedIds)
    const activatedEntries = candidateWorldEntries.filter(entry => activeSet.has(entry.id))
    const budgetedWi = applyWorldInfoBudget(activatedEntries, wiBudgetTokens)
    if (budgetedWi.droppedIds.length > 0) {
      droppedWorldInfoIds = budgetedWi.droppedIds
      wi = evaluateWorldInfo({
        entries: budgetedWi.kept,
        messages: recentTexts,
        scanDepth: preset.wiScanDepth ?? opts.config.defaultScanDepth,
        recursive: false,
        charName,
        userName,
        timedState: prevTimed,
        turn: completedAssistantTurns,
        config: opts.config,
      })
    }
  }
  opts.onTimedState?.(wi.nextTimedState, prevTimed)

  const mvuProj = deriveSessionMvuProjection(events, mergedWorldEntries)
  const mvuRules = extractMvuUpdateRules(mergedWorldEntries)
  const mvuContextLines: string[] = []
  if (effectiveMvu && Object.keys(mvuProj.variables).length > 0) {
    mvuContextLines.push(`[Current Story Variables (MVU)]\n${JSON.stringify(mvuProj.variables)}`)
  }
  if (effectiveMvu && mvuRules) {
    mvuContextLines.push(`[Variable Update Protocol (<UpdateVariable>)]\n${mvuRules}`)
  }

  let memories: readonly (typeof rawMemories)[number][] = rawMemories
  let droppedMemoryIds: readonly string[] = []
  if (availableInputTokens > 0 && contextBudget !== undefined && memories.length > 0) {
    const memBudgetTokens = Math.max(64, Math.floor(availableInputTokens * contextBudget.memoryBudgetRatio))
    const budgetedMem = applyMemoriesBudget(memories, memBudgetTokens)
    memories = budgetedMem.kept
    droppedMemoryIds = budgetedMem.droppedIds
  }
  const activeGuides = effectiveGuides
    ? scanned.latestGuides.filter(g => g.enabled && g.text.trim() !== '')
    : []
  const posture = effectivePosture ? scanned.posture : null

  // 稳定前缀部分仅包含开局冻结的用户偏好，避免每轮动态内容变动破坏 KV/Prompt 缓存。
  const stablePrefixBlocks: string[] = []
  if (frozenProfile?.enabled && frozenProfile.frozenText) {
    stablePrefixBlocks.push(`[Player Preference Profile (Session Frozen)]\n${frozenProfile.frozenText}`)
  }

  // 每轮动态增量统一放在历史消息之后（postHistory 之前），保持前置对话历史缓存稳定。
  const tailIncrementalBlocks: string[] = []
  if (activeGuides.length > 0) {
    tailIncrementalBlocks.push(
      `[Ongoing Session Guide (Follow on every turn)]\n${activeGuides.map(g => `- ${g.text}`).join('\n')}`,
    )
  }
  if (posture !== null && posture.summary.trim() !== '') {
    tailIncrementalBlocks.push(`[Current Character Posture & Scene Position]\n${posture.summary.trim()}`)
  }
  if (scriptBlock) tailIncrementalBlocks.push(scriptBlock)
  let memoriesChars = 0
  if (memories.length > 0) {
    const pinnedFirst = [...memories].sort((a, b) => Number(b.pinned) - Number(a.pinned))
    const memoriesBlock = `[Long-Term Story Memory]\n${pinnedFirst.slice(0, opts.config.memoryTopN).map(m => `- ${m.title}: ${m.content}`).join('\n')}`
    memoriesChars = memoriesBlock.length
    tailIncrementalBlocks.push(memoriesBlock)
  }
  const castResult = cast.length > 0
    ? formatIncrementalCastPrompt({
      cast,
      recentTexts,
      postureCharacters: posture?.characters,
      maxFullProfiles: opts.config.castTopN,
    })
    : { activeIds: [], indexedIds: [], promptBlock: '' }
  if (castResult.promptBlock) {
    tailIncrementalBlocks.push(castResult.promptBlock)
  }
  const writingSkillsResult = effectiveWritingSkills
    ? evaluateWritingSkills({
      skills: mergeWithBuiltinWritingSkills(storedWritingSkills),
      recentTexts,
      postureSummary: posture?.summary,
      scenarioId: scenario?.workspaceId,
      maxActive: opts.config.writingSkillsMaxActive,
      scanMessages: opts.config.writingSkillsScanMessages,
    })
    : { activated: [], activatedIds: [], matchedSceneTypes: [], promptBlock: '' }
  if (writingSkillsResult.promptBlock) {
    tailIncrementalBlocks.push(writingSkillsResult.promptBlock)
  }
  const activatedWritingSkillDetails: TavernWritingSkillActivationDetail[] = writingSkillsResult.activated.map(skill => ({
    id: skill.id,
    name: skill.name,
    sceneType: skill.sceneType,
    matchedTriggers: writingSkillsResult.matchedTriggersById?.[skill.id] ?? [],
  }))

  let recalledFloorNumbers: readonly number[] = []
  if (!isMinimal && sessionConfig?.autoRecallRelevantFloors === true && rawTranscript.length > 6) {
    const recentWindow = 6
    const docs: Bm25FloorDocument[] = rawTranscript.map((msg, idx) => {
      const raw = extractMessageText(msg)
      return {
        floor: idx + 1,
        seq: idx + 1,
        role: msg.role,
        text: msg.role === 'assistant' ? stripMvuProtocolBlocks(raw).trim() : raw.trim(),
      }
    })
    const querySeed = docs.slice(-2).map(d => d.text).join('\n')
    const excludeFloors = new Set<number>()
    for (let f = Math.max(1, docs.length - recentWindow + 1); f <= docs.length; f++) {
      excludeFloors.add(f)
    }
    const latestSeq = events.at(-1)?.seq ?? 0
    const bm25 = getOrBuildBm25Index(`auto:${opts.session.id}:${String(latestSeq)}:${String(docs.length)}`, docs)
    const hits = bm25.search({
      query: querySeed,
      limit: sessionConfig.autoRecallTopK ?? 3,
      excludeFloors,
      recencyBoost: 0.1,
    })
    if (hits.length > 0) {
      recalledFloorNumbers = hits.map(h => h.floor)
      tailIncrementalBlocks.push(
        `[Auto-Recalled Earlier Story Context (BM25)]\n${hits.map(h => `- [Floor #${String(h.floor)} (${h.role})]: ${h.snippet}`).join('\n')}`,
      )
    }
  }

  let lastUserMsg: Message | undefined
  for (let i = rawTranscript.length - 1; i >= 0; i--) {
    const candidate = rawTranscript[i]
    if (candidate?.role === 'user') {
      lastUserMsg = candidate
      break
    }
  }
  let groupSpeakerCardId: string | undefined
  let groupSpeakerName: string | undefined
  let activeCard = card
  let activeCharName = charName
  if (!isMinimal && sessionConfig?.groupConfig?.enabled === true && sessionConfig.groupConfig.memberCardIds.length > 0) {
    const loadedCards = (await Promise.all(
      sessionConfig.groupConfig.memberCardIds.map(id => opts.assetStore.getCard(id)),
    )).filter((c): c is TavernCardRecord => c !== null)
    const selection = selectNextGroupSpeaker({
      config: sessionConfig.groupConfig,
      cards: loadedCards,
      latestUserText: lastUserMsg !== undefined ? extractMessageText(lastUserMsg) : '',
      turnSeed: completedAssistantTurns,
    })
    if (selection.speakerCardId !== null) {
      const picked = loadedCards.find(c => c.cardId === selection.speakerCardId)
      if (picked !== undefined) {
        activeCard = picked
        activeCharName = picked.name
        groupSpeakerCardId = picked.cardId
        groupSpeakerName = picked.name
        opts.onGroupSpeakerSelected?.({
          speakerCardId: picked.cardId,
          usedManualOverride: selection.reason === 'manual_override',
        })
        const others = loadedCards.filter(c => c.cardId !== picked.cardId)
        const groupBlock = buildGroupCastPromptBlock({
          speakerCard: picked,
          otherMembers: others,
          mutedCardIds: sessionConfig.groupConfig.mutedCardIds,
        })
        if (groupBlock) tailIncrementalBlocks.push(groupBlock)
      }
    }
  }

  const applyPromptRegex = (text: string): string =>
    applyTavernRegex({
      text,
      placement: TAVERN_PROMPT_PLACEMENT,
      rules,
      charName: activeCharName,
      userName,
      promptOnly: true,
    })

  const damper = !isMinimal && lastUserMsg !== undefined
    ? evaluateNarrativeDamper(extractMessageText(lastUserMsg), userName, opts.config)
    : undefined

  const authorsNote = !isMinimal ? sessionConfig?.authorsNote : undefined
  const authorsNoteInjected = shouldInjectAuthorsNote(authorsNote, completedAssistantTurns)
  const expandedAuthorsNote = authorsNoteInjected && authorsNote !== undefined
    ? applyPromptRegex(expandDynamicMacros(authorsNote.content, {
      charName: activeCharName,
      userName,
      vars: mvuProj.variables,
    })).trim()
    : ''
  const authorsNoteBlock = expandedAuthorsNote !== '' ? `[Author's Note]\n${expandedAuthorsNote}` : ''

  const scenarioText = [
    authorsNote?.position === 'before_scenario' && authorsNoteBlock ? authorsNoteBlock : '',
    scenario?.synopsis.trim() ? `[Scenario Synopsis: ${scenario.title}]\n${scenario.synopsis.trim()}` : '',
    activeCard?.data.scenario ?? '',
    authorsNote?.position === 'after_scenario' && authorsNoteBlock ? authorsNoteBlock : '',
  ].filter(Boolean).join('\n\n')

  const activePreset = effectivePreset
    ? preset
    : { ...preset, prompts: preset.prompts.filter(p => p.marker === true) }

  const useStructuredSystem = preset.mergeSystemMessages === true

  const expandWorldText = (raw: string): string =>
    applyPromptRegex(expandDynamicMacros(raw, {
      charName: activeCharName,
      userName,
      vars: mvuProj.variables,
    }))

  // Split activated non-at_depth World Info into static prefix (constant entries)
  // vs tail incremental block (keyword/recursion/sticky entries) so dynamic lore
  // activations never mutate Message #0 and invalidate 100k+ tokens of KV cache.
  const wiEntryById = new Map(candidateWorldEntries.map(entry => [entry.id, entry]))
  const staticWiBefore: string[] = []
  const staticWiAfter: string[] = []
  const dynamicWiTail: string[] = []
  for (const id of wi.activatedIds) {
    const entry = wiEntryById.get(id)
    if (entry === undefined) continue
    if (entry.position === 'at_depth' || entry.position === 4) continue
    const formatted = entry.content
      .replaceAll('{{char}}', activeCharName)
      .replaceAll('{{user}}', userName)
      .trim()
    if (!formatted) continue
    if (entry.constant) {
      if (entry.position === 'after_char' || entry.position === 1 || entry.position === 'after_an' || entry.position === 3) {
        staticWiAfter.push(formatted)
      } else {
        staticWiBefore.push(formatted)
      }
    } else {
      dynamicWiTail.push(formatted)
    }
  }
  if (dynamicWiTail.length > 0) {
    tailIncrementalBlocks.push(
      `[Triggered World Info (Dynamic Lore)]\n${expandWorldText(dynamicWiTail.join('\n\n'))}`,
    )
  }

  const compiled = compilePresetSegments({
    preset: activePreset,
    charName: activeCharName,
    userName,
    charDescription: activeCard?.data.description ?? '',
    charPersonality: isMinimal ? '' : (activeCard?.data.personality ?? ''),
    scenario: scenarioText,
    personaDescription: stablePrefixBlocks.join('\n\n'),
    dialogueExamples: isMinimal ? '' : (activeCard?.data.mes_example ?? ''),
    worldInfoBefore: expandWorldText(staticWiBefore.join('\n\n')),
    worldInfoAfter: expandWorldText(staticWiAfter.join('\n\n')),
    postHistoryCardInstructions: isMinimal ? '' : (activeCard?.data.post_history_instructions ?? ''),
    mvuSummary: [
      ...tailIncrementalBlocks,
      ...mvuContextLines,
      ...(damper?.shouldInject ? [damper.injectionText] : []),
    ].join('\n\n'),
    vars: mvuProj.variables,
    structuredTags: useStructuredSystem,
  })

  const out: Message[] = []
  // Inherited log context comes first so the roleplay prompt reads as the more
  // specific instruction on top of it.
  out.push(...inheritedSystemMessages)
  if (!isMinimal && activeCard?.data.system_prompt) {
    // A card's static prompt is re-expanded on every assembly, so it must not
    // collect mutations; only the newest turn does.
    const expandedCardSystem = expandDynamicMacros(activeCard.data.system_prompt, {
      charName: activeCharName,
      userName,
      vars: mvuProj.variables,
    })
    out.push(createSystemMessage(
      useStructuredSystem ? `<card_system>\n${expandedCardSystem}\n</card_system>` : expandedCardSystem,
    ))
  }
  for (const pre of compiled.preHistory) {
    out.push(
      pre.role === 'user'
        ? createUserMessage({ content: [{ type: 'text', text: applyPromptRegex(pre.text) }], source: { kind: 'user' } })
        : pre.role === 'assistant'
          ? createAssistantMessage({ content: [{ type: 'text', text: applyPromptRegex(pre.text) }], source: { provider: 'tavern', model: 'preset' } })
          : createSystemMessage(applyPromptRegex(pre.text)),
    )
  }
  const mergedOut: Message[] = [...ensureSingleLeadingSystem(out)]
  const postHistoryOut: Message[] = []
  for (const post of compiled.postHistory) {
    const text = applyPromptRegex(post.text)
    postHistoryOut.push(
      post.role === 'assistant'
        ? createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'tavern', model: 'preset' } })
        : createStoryInstructionMessage(text),
    )
  }

  // Apply regex to transcript turns without modifying stored session log, and strip internal protocol tags if appropriate.
  // Only the newest turn may assign variables. A multi-step turn assembles the
  // same history on every step, so letting an older message's `{{.counter++}}`
  // collect a mutation would apply it once per step.
  const lastIdx = rawTranscript.length - 1
  const nonHistoryTokens = [...mergedOut, ...postHistoryOut]
    .reduce((sum, msg) => sum + estimateTavernTokens(extractMessageText(msg)), 0)
  const remainingHistoryTokens = Math.max(128, availableInputTokens - nonHistoryTokens)

  // Pre-narrow the raw transcript before macros/regex/freeze when a token budget
  // is active. The superset uses 1.5x the history budget plus a fixed cushion so
  // every message that exact trimming could retain (including greeting and tail)
  // remains a candidate, while doomed floors never pay for regex or macro work.
  type RawTurn = (typeof rawTranscript)[number]
  let candidates: readonly { readonly msg: RawTurn; readonly origIdx: number }[] = rawTranscript.map((msg, origIdx) => ({ msg, origIdx }))
  let preTrimmed = 0
  if (availableInputTokens > 0 && contextBudget !== undefined && rawTranscript.length > 16) {
    const superset = applyHistoryTokenBudget(
      rawTranscript,
      extractMessageText,
      Math.ceil(remainingHistoryTokens * 1.5) + 512,
      contextBudget.trimStrategy,
    )
    const keptSet = new Set<RawTurn>(superset.kept)
    const narrowed: { readonly msg: RawTurn; readonly origIdx: number }[] = []
    for (let origIdx = 0; origIdx < rawTranscript.length; origIdx++) {
      const msg = rawTranscript[origIdx]
      // `lastIdx` always stays so `macroVarOps` can still collect from the newest turn.
      if (msg !== undefined && (keptSet.has(msg) || origIdx === lastIdx)) {
        narrowed.push({ msg, origIdx })
      }
    }
    candidates = narrowed
    preTrimmed = rawTranscript.length - candidates.length
  }

  let historyOut: Message[] = candidates.map(({ msg, origIdx }) => {
    const depth = rawTranscript.length - 1 - origIdx
    const rawText = extractMessageText(msg)
    const stripped = msg.role === 'assistant' ? stripMvuProtocolBlocks(rawText) : rawText
    const formatted = applyTavernRegex({
      text: expandDynamicMacros(stripped, {
        charName,
        userName,
        vars: mvuProj.variables,
        ...(origIdx === lastIdx ? { varOps: macroVarOps } : {}),
      }),
      placement: TAVERN_PROMPT_PLACEMENT,
      rules,
      charName,
      userName,
      depth,
      promptOnly: true,
    })
    if (msg.role === 'user') {
      return freezeMessage({
        id: msg.id,
        role: 'user',
        content: [{ type: 'text', text: formatted }],
        source: msg.source,
      })
    }
    return freezeMessage({
      id: msg.id,
      role: 'assistant',
      content: [{ type: 'text', text: formatted }],
      source: msg.source,
    })
  })

  let exactTrimmed = 0
  if (availableInputTokens > 0 && contextBudget !== undefined && historyOut.length > 0) {
    const trimmed = applyHistoryTokenBudget(
      historyOut,
      extractMessageText,
      remainingHistoryTokens,
      contextBudget.trimStrategy,
    )
    historyOut = [...trimmed.kept]
    exactTrimmed = trimmed.trimmedCount
  }
  const trimmedFloorsCount = preTrimmed + exactTrimmed

  // Insert `atDepth` World Info entries directly into history relative to chat tail.
  // A card or world book may declare `role: 'system'` for such an entry; keep its
  // requested depth, but never emit a system-role message after the leading one.
  for (const depthItem of wi.atDepth) {
    const insertAt = Math.max(0, historyOut.length - depthItem.depth)
    const cleanText = expandWorldText(depthItem.content)
    if (!cleanText) continue
    const msg: Message = depthItem.role === 'assistant'
      ? createAssistantMessage({ content: [{ type: 'text', text: cleanText }], source: { provider: 'tavern', model: 'world-info' } })
      : depthItem.role === 'user'
        ? createUserMessage({ content: [{ type: 'text', text: cleanText }], source: { kind: 'user' } })
        : createStoryInstructionMessage(cleanText)
    historyOut.splice(insertAt, 0, msg)
  }

  // Insert floating `in_chat` Author's Note at requested depth from tail.
  if (authorsNote?.position === 'in_chat' && authorsNoteBlock !== '') {
    const insertAt = Math.max(0, historyOut.length - authorsNote.depth)
    const noteMsg: Message = authorsNote.role === 'assistant'
      ? createAssistantMessage({ content: [{ type: 'text', text: authorsNoteBlock }], source: { provider: 'tavern', model: 'authors-note' } })
      : authorsNote.role === 'user'
        ? createUserMessage({ content: [{ type: 'text', text: authorsNoteBlock }], source: { kind: 'user' } })
        : createStoryInstructionMessage(authorsNoteBlock)
    historyOut.splice(insertAt, 0, noteMsg)
  }

  mergedOut.push(...historyOut)
  mergedOut.push(...postHistoryOut)

  const hasNonSystem = mergedOut.some(m => m.role !== 'system')
  if (sliced.regenerationNote) {
    mergedOut.push(createStoryInstructionMessage(sliced.regenerationNote))
  } else if (opts.settlement?.kind === 'continue') {
    const tailText = sliced.continueTarget ? extractMessageText(sliced.continueTarget) : ''
    mergedOut.push(createStoryInstructionMessage(
      `[Continue seamlessly right after the exact ending of ${charName}'s last reply ("${tailText.slice(-opts.config.continueTailChars)}"). Do not repeat existing text.]`,
    ))
  } else if (!hasNonSystem) {
    mergedOut.push(createUserMessage({ content: [{ type: 'text', text: '[Begin the scene naturally.]' }], source: { kind: 'user' } }))
  }

  if (macroVarOps.length > 0) {
    opts.onVarOps?.({
      ops: macroVarOps,
      events,
      mergedWorldEntries,
      charName,
    })
  }
  const totalUsedTokens = mergedOut.reduce((sum, msg) => sum + estimateTavernTokens(extractMessageText(msg)), 0)
  const budgetSummary = buildBudgetSummary({
    budget: contextBudget,
    usedTokens: totalUsedTokens,
    trimmedFloorsCount,
    droppedWorldInfoIds,
    droppedMemoryIds,
    authorsNoteInjected: authorsNoteBlock !== '',
  })
  opts.onDiagnostic?.({
    assets,
    settings: sessionSettings,
    activatedWorldInfoIds: wi.activatedIds,
    activatedWorldInfoDetails: wi.activationDetails ?? [],
    activatedWritingSkillIds: writingSkillsResult.activatedIds,
    activatedWritingSkillDetails,
    activeCastIds: castResult.activeIds,
    recalledFloorNumbers,
    ...(groupSpeakerCardId !== undefined ? { groupSpeakerCardId } : {}),
    ...(groupSpeakerName !== undefined ? { groupSpeakerName } : {}),
    worldInfoChars: wi.combinedText.length,
    castChars: castResult.promptBlock.length,
    writingSkillsChars: writingSkillsResult.promptBlock.length,
    memoriesChars,
    historyChars: historyOut.reduce((sum, msg) => sum + extractMessageText(msg).length, 0),
    userProfileChars: frozenProfile?.enabled && frozenProfile.frozenText ? frozenProfile.frozenText.length : 0,
    cardSystemChars: !isMinimal ? (activeCard?.data.system_prompt?.length ?? 0) : 0,
    mesExampleChars: !isMinimal ? (activeCard?.data.mes_example?.length ?? 0) : 0,
    postHistoryChars: !isMinimal ? (activeCard?.data.post_history_instructions?.length ?? 0) : 0,
    damperTriggered: damper?.shouldInject === true,
    authorsNoteInjected: authorsNoteBlock !== '',
    estimatedTokens: totalUsedTokens,
    ...(budgetSummary !== undefined ? { budgetSummary } : {}),
  })
  return mergedOut
}

/**
 * Guarantee that no `system` message ever appears after a non-system message
 * (gateways like WorkBuddy/Tencent reject trailing `system` turns). When
 * `collapseLeading` is true, also fold consecutive leading `system` messages
 * into a single structured message.
 */
export function ensureSingleLeadingSystem(
  messages: readonly Message[],
): readonly Message[] {
  const leading = mergeLeadingSystemMessages(messages)
  let seenNonSystem = false
  let rewritten = false
  const out: Message[] = []
  for (const msg of leading) {
    if (msg.role !== 'system') {
      seenNonSystem = true
      out.push(msg)
    } else if (!seenNonSystem) {
      out.push(msg)
    } else {
      rewritten = true
      out.push(createStoryInstructionMessage(extractMessageText(msg)))
    }
  }
  return rewritten ? out : leading
}

/**
 * Collapse consecutive leading `system` messages into a single structured `system` message.
 * Preserves any non-system message and everything that follows it.
 */
export function mergeLeadingSystemMessages(messages: readonly Message[]): readonly Message[] {
  const leadingTexts: string[] = []
  let idx = 0
  while (idx < messages.length) {
    const msg = messages[idx]
    if (msg === undefined || msg.role !== 'system') break
    const text = extractMessageText(msg).trim()
    if (text !== '') leadingTexts.push(text)
    idx += 1
  }
  if (leadingTexts.length <= 1) return messages
  return [
    createSystemMessage(leadingTexts.join('\n\n')),
    ...messages.slice(idx),
  ]
}

/**
 * Produce a read-only outbound prompt structure summary without mutating session events.
 * Useful for diagnosing why an upstream gateway rejected or truncated a request.
 */
export async function inspectTavernPromptAssembly(opts: {
  readonly session: Session
  readonly assetStore: TavernAssetStore
  readonly config: ResolvedConfig
  readonly scenario?: TavernScenarioProfile | null | undefined
  readonly draftUserMessage?: string | undefined
  readonly activeModel?: {
    readonly provider?: string | undefined
    readonly model?: string | undefined
    readonly reasoningEffort?: string | undefined
  } | undefined
  /** Per-message preview character cap; defaults to 20000, `0` returns full text. */
  readonly previewLimit?: number | undefined
}): Promise<TavernPromptPreview> {
  // oxlint-disable-next-line typescript/no-deprecated -- 只读快照构造出站结构诊断
  const events = opts.session.snapshotEvents()
  const eventBySeq = indexEventsBySeq(events)
  const folded = foldSurface(events, [...tavernMessageProjections])
  const baseMessages: Message[] = []
  for (const seq of folded.nodes) {
    const projected = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (projected !== undefined) baseMessages.push(projected)
  }
  const draft = opts.draftUserMessage?.trim()
  if (draft) {
    baseMessages.push(createUserMessage({ content: [{ type: 'text', text: draft }], source: { kind: 'user' } }))
  }

  let diag: TavernAssemblyDiagnostic | undefined
  // Intentionally omit onVarOps and onTimedState so inspection stays side-effect free.
  const assembled = await assembleTavernMessages({
    session: opts.session,
    baseMessages,
    assetStore: opts.assetStore,
    config: opts.config,
    scenario: opts.scenario,
    onDiagnostic: (info) => { diag = info },
  })

  // Fallback only when neither card nor scenario is bound and assembleTavernMessages returned early.
  const assets = diag?.assets ?? await resolveSessionTavernAssets(events, opts.assetStore, opts.scenario ?? null)
  const settings = diag?.settings ?? resolveSessionSettings(events)

  const rawLimit = opts.previewLimit ?? 20_000
  const previewLimit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 20_000
  const messages: TavernPromptPreviewMessage[] = assembled.map((msg) => {
    const rawText = extractMessageText(msg)
    const chars = rawText.length
    const kind = 'kind' in msg.source ? msg.source.kind : 'model'
    return {
      role: msg.role,
      chars,
      source: kind,
      preview: previewLimit > 0 && chars > previewLimit
        ? rawText.slice(0, previewLimit)
        : rawText,
    }
  })

  const trailingSystemCount = messages.slice(1).filter(m => m.role === 'system').length
  const presetOverrides = extractPresetSamplingOverrides(assets.preset.sampling)
  const totalChars = messages.reduce((sum, m) => sum + m.chars, 0)
  const estimatedTokens = diag?.estimatedTokens ?? assembled.reduce((sum, msg) => sum + estimateTavernTokens(extractMessageText(msg)), 0)
  return {
    presetId: assets.preset.id,
    presetName: assets.preset.name,
    mergeSystemMessages: assets.preset.mergeSystemMessages === true,
    promptMode: settings.promptMode,
    trailingSystemCount,
    damperTriggered: diag?.damperTriggered ?? false,
    ...(diag?.authorsNoteInjected ? { authorsNoteInjected: true } : {}),
    ...(diag?.budgetSummary !== undefined ? { budgetSummary: diag.budgetSummary } : {}),
    ...(opts.activeModel?.provider !== undefined ? { provider: opts.activeModel.provider } : {}),
    ...(opts.activeModel?.model !== undefined ? { model: opts.activeModel.model } : {}),
    sampling: {
      ...(presetOverrides.temperature !== undefined ? { temperature: presetOverrides.temperature } : {}),
      ...(presetOverrides.topP !== undefined ? { topP: presetOverrides.topP } : {}),
      ...(presetOverrides.maxTokens !== undefined ? { maxTokens: presetOverrides.maxTokens } : {}),
      ...(presetOverrides.reasoningEffort !== undefined
        ? { reasoningEffort: presetOverrides.reasoningEffort }
        : opts.activeModel?.reasoningEffort !== undefined
          ? { reasoningEffort: opts.activeModel.reasoningEffort }
          : {}),
    },
    activatedWorldInfoIds: diag?.activatedWorldInfoIds ?? [],
    ...(diag !== undefined && diag.activatedWorldInfoDetails.length > 0
      ? { activatedWorldInfoDetails: diag.activatedWorldInfoDetails }
      : {}),
    ...(diag !== undefined && diag.activatedWritingSkillIds.length > 0
      ? { activatedWritingSkillIds: diag.activatedWritingSkillIds }
      : {}),
    ...(diag !== undefined && diag.activatedWritingSkillDetails.length > 0
      ? { activatedWritingSkillDetails: diag.activatedWritingSkillDetails }
      : {}),
    ...(diag !== undefined && diag.activeCastIds.length > 0
      ? { activeCastIds: diag.activeCastIds }
      : {}),
    ...(diag !== undefined && diag.recalledFloorNumbers.length > 0
      ? { recalledFloorNumbers: diag.recalledFloorNumbers }
      : {}),
    ...(diag?.groupSpeakerCardId !== undefined ? { groupSpeakerCardId: diag.groupSpeakerCardId } : {}),
    ...(diag?.groupSpeakerName !== undefined ? { groupSpeakerName: diag.groupSpeakerName } : {}),
    breakdown: {
      userProfileChars: diag?.userProfileChars ?? 0,
      cardSystemChars: diag?.cardSystemChars ?? 0,
      mesExampleChars: diag?.mesExampleChars ?? 0,
      postHistoryChars: diag?.postHistoryChars ?? 0,
      worldInfoChars: diag?.worldInfoChars ?? 0,
      castChars: diag?.castChars ?? 0,
      writingSkillsChars: diag?.writingSkillsChars ?? 0,
      memoriesChars: diag?.memoriesChars ?? 0,
      historyChars: diag?.historyChars ?? 0,
    },
    totalChars,
    estimatedTokens,
    messages,
  }
}

/** Safely locate the latest assistant/greeting floor message text and active swipe in a turn. */
export function findLatestAssistantFloor(events: readonly SessionEvent[]): {
  readonly targetSeq: SessionSeq
  readonly swipeIndex: number
  readonly text: string
} | null {
  // Track the active swipe and current display text per floor so inactive
  // `tavern/swipe-added` (`activate: false`) or superseded swipes never hijack
  // the MVU commit anchor.
  const activeSwipes = new Map<number, number>()
  const activeTexts = new Map<number, string>()
  for (const e of events) {
    if (e.type === 'tavern/greeting' && e.surfaceOp === 'append') {
      activeSwipes.set(e.seq, e.data.greetingIndex)
      activeTexts.set(e.seq, extractMessageText(e.data.message))
    } else if (e.type === 'assistant/message' && e.surfaceOp === 'append') {
      activeSwipes.set(e.seq, 0)
      activeTexts.set(e.seq, extractMessageText(e.data.message))
    } else if ((e.type === 'tavern/swipe-added' && e.data.activate) || e.type === 'tavern/swipe-selected') {
      activeSwipes.set(e.data.targetSeq, e.data.swipeIndex)
      activeTexts.set(e.data.targetSeq, extractMessageText(e.data.message))
    } else if (e.type === 'tavern/message-edited' && e.data.message.role === 'assistant') {
      const currentSwipe = activeSwipes.get(e.data.targetSeq) ?? 0
      const editedSwipe = e.data.swipeIndex ?? currentSwipe
      if (editedSwipe === currentSwipe) {
        activeTexts.set(e.data.targetSeq, extractMessageText(e.data.message))
      }
    }
  }

  for (let i = events.length - 1; i >= 0; i--) {
    // A session log is dense; the guard skips a sparse array's hole.
    /* v8 ignore next -- a dense log has no hole */
    const e = events[i]
    /* v8 ignore next -- the loop bounds `i` below a dense array's length */
    if (e === undefined) continue
    if ((e.type === 'tavern/swipe-added' && e.data.activate) || e.type === 'tavern/swipe-selected') {
      return {
        targetSeq: e.data.targetSeq,
        swipeIndex: activeSwipes.get(e.data.targetSeq) ?? e.data.swipeIndex,
        text: activeTexts.get(e.data.targetSeq) ?? extractMessageText(e.data.message),
      }
    }
    if (e.type === 'tavern/message-edited' && e.data.message.role === 'assistant') {
      return {
        targetSeq: e.data.targetSeq,
        swipeIndex: e.data.swipeIndex ?? activeSwipes.get(e.data.targetSeq) ?? 0,
        text: extractMessageText(e.data.message),
      }
    }
    if (e.type === 'assistant/message' && e.surfaceOp === 'append') {
      return {
        targetSeq: e.seq,
        swipeIndex: activeSwipes.get(e.seq) ?? 0,
        text: activeTexts.get(e.seq) ?? extractMessageText(e.data.message),
      }
    }
    if (e.type === 'tavern/greeting' && e.surfaceOp === 'append') {
      return {
        targetSeq: e.seq,
        swipeIndex: activeSwipes.get(e.seq) ?? e.data.greetingIndex,
        text: activeTexts.get(e.seq) ?? extractMessageText(e.data.message),
      }
    }
  }
  return null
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
