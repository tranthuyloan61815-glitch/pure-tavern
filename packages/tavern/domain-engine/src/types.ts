/**
 * Browser-safe shared domain types for Pure Tavern evaluation, MVU state, and runtime telemetry.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/types
 */

import type { TavernMemoryEntry, TavernWritingSceneType } from '@deepseek-ai/dsh-tavern-asset-library/types'

export * from '@deepseek-ai/dsh-tavern-asset-library/types'

/** Individual MVU mutation command. */
export interface MvuCommand {
  readonly op: 'set' | 'add' | 'assign' | 'insert' | 'remove'
  readonly path: string
  readonly value?: unknown
}

/** Semantic diff entry between two MVU state trees. */
export interface MvuDiffEntry {
  readonly kind: 'set' | 'add' | 'remove' | 'change'
  readonly path: string
  readonly before?: unknown
  readonly after?: unknown
}

/** Bounds and/or enum and immutability restriction on one MVU variable path. */
export interface TavernMvuConstraint {
  readonly path: string
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly allowedValues?: readonly TavernJsonPrimitive[] | undefined
  readonly readOnly?: boolean | undefined
}

/** Numeric or strict-equality milestone evaluated against one MVU variable path. */
export interface TavernMvuThresholdRule {
  readonly id: string
  readonly path: string
  readonly op: '>=' | '<=' | '>' | '<' | '==' | '!='
  readonly value: TavernJsonPrimitive
  readonly label: string
  readonly unlockNote?: string | undefined
  readonly once?: boolean | undefined
}

/** One `tavern/state-committed` snapshot aligned to a visible story floor. */
export interface TavernMvuTimelineEntry {
  readonly seq: number
  readonly targetSeq: number
  readonly floorNo: number
  readonly swipeIndex?: number | undefined
  readonly summary: string
  readonly changes: readonly MvuDiffEntry[]
  readonly variables: TavernVarMap
}

/** Persistent timed World Info state for sticky/cooldown/delay entries. */
export interface TavernWorldTimedEntryState {
  readonly stickyUntilTurn: number
  readonly cooldownUntilTurn: number
}

/** Accumulated timed state map keyed by World Info entry id. */
export interface TavernWorldTimedState {
  readonly turn: number
  readonly entries: Readonly<Record<string, TavernWorldTimedEntryState>>
}

/** Trigger reason explaining why a World Info entry activated. */
export interface WorldInfoActivationDetail {
  readonly id: string
  readonly comment: string
  readonly reason: 'constant' | 'sticky' | 'keyword' | 'recursion'
  readonly matchedKey?: string | undefined
  readonly chars: number
}

/** World Info activation result sorted by insertion order and depth. */
export interface WorldInfoEvaluationResult {
  readonly activatedIds: readonly string[]
  readonly activationDetails?: readonly WorldInfoActivationDetail[] | undefined
  readonly beforeChar: readonly string[]
  readonly afterChar: readonly string[]
  readonly beforeAn: readonly string[]
  readonly afterAn: readonly string[]
  readonly atDepth: readonly {
    readonly depth: number
    readonly role: 'system' | 'user' | 'assistant'
    readonly order: number
    readonly content: string
  }[]
  readonly combinedText: string
  readonly nextTimedState: TavernWorldTimedState
}

/** Narrative pacing & anti-impersonation damper assessment. */
export interface NarrativeDamperResult {
  readonly shouldInject: boolean
  readonly reason: string
  readonly score: number
  readonly userActionSignal: boolean
  readonly userDialogueSignal: boolean
  readonly injectionText: string
}

/** Strict JSON scalar & container values compatible with DSH event payloads. */
export type TavernJsonPrimitive = string | number | boolean | null
export type TavernJsonValue = TavernJsonPrimitive | TavernJsonValue[] | { [key: string]: TavernJsonValue }
export type TavernVarMap = Record<string, TavernJsonValue>

/** Short preview of a visible story floor for status-panel selection. */
export interface TavernRecentFloorSummary {
  readonly floor: number
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly preview: string
}

/** Session-scoped Tavern state projection derived from durable events. */
export interface TavernSessionMvuProjection {
  readonly variables: TavernVarMap
  readonly lastDiff: readonly MvuDiffEntry[]
  readonly summary: string
  readonly targetSeq?: number | undefined
  readonly swipeIndex?: number | undefined
  /**
   * Id of the story script this session reads, when one is bound.
   *
   * Resolved the way the turn-stopping hook resolves it, so a panel can show the
   * script in play rather than whichever the library lists first.
   */
  readonly scriptId?: string | undefined
  readonly cardId?: string | undefined
  readonly cardName?: string | undefined
  readonly cardTags?: readonly string[] | undefined
  readonly worldBookIds?: readonly string[] | undefined
  readonly recentFloors?: readonly TavernRecentFloorSummary[] | undefined
}

/** 单个会话级持续导演指引（Guide）条目。 */
export interface TavernSessionGuideItem {
  readonly id: string
  readonly text: string
  readonly enabled: boolean
  readonly createdAt: number
}

/** 行动候选项或场景变化条目。 */
export interface TavernCandidateItem {
  readonly id: string
  readonly kind: 'action' | 'scene'
  readonly text: string
}

/** 单个人物姿势与当前位置/衣着摘要。 */
export interface TavernPostureCharacter {
  readonly name: string
  readonly location?: string
  readonly posture: string
  readonly outfit?: string
}

/** 本局人物姿势快照。 */
export interface TavernPostureSnapshot {
  readonly targetSeq: number
  readonly summary: string
  readonly characters: readonly TavernPostureCharacter[]
  readonly updatedAt: number
}

/** 后台任务运行状态。 */
export interface TavernBackgroundTaskStatus {
  readonly targetSeq: number
  readonly task: 'candidates' | 'settlement'
  readonly status: 'running' | 'done' | 'failed'
  readonly error?: string | undefined
  readonly updatedAt: number
}

/** 前台提示词注入模式：完整酒馆 / 高自由文笔 / 极简纯对话。 */
export type TavernPromptMode = 'full' | 'high-freedom' | 'minimal'

/** 会话级纯酒馆开关与后台模型偏好。 */
export interface TavernSessionSettings {
  readonly autoCandidates: boolean
  readonly mvuInjectMode: 'summary' | 'display-only'
  readonly promptMode: TavernPromptMode
  readonly injectWorldInfo: boolean
  readonly injectPreset: boolean
  readonly injectPosture: boolean
  readonly injectGuides: boolean
  /** Whether per-scene writing skills are injected (omitted defaults to enabled). */
  readonly injectWritingSkills?: boolean | undefined
  readonly backgroundModel?: {
    readonly provider: string
    readonly model: string
  } | null | undefined
}

/** 供客户端诊断区消费的只读出站提示词结构摘要。 */
export interface TavernPromptPreviewMessage {
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  readonly chars: number
  readonly source: string
  /** 消息正文预览（默认最多 20000 字符，可通过 previewLimit 调整），用于前端展开查看出站上下文。 */
  readonly preview?: string | undefined
}

export interface TavernPromptPreviewBreakdown {
  readonly userProfileChars: number
  readonly cardSystemChars: number
  readonly mesExampleChars: number
  readonly postHistoryChars: number
  readonly worldInfoChars: number
  readonly castChars?: number | undefined
  readonly writingSkillsChars?: number | undefined
  readonly memoriesChars?: number | undefined
  readonly historyChars?: number | undefined
}

/** Per-skill trigger attribution returned in prompt preview diagnostics. */
export interface TavernWritingSkillActivationDetail {
  readonly id: string
  readonly name: string
  readonly sceneType: TavernWritingSceneType
  readonly matchedTriggers: readonly string[]
}

/** Budget utilization & trimming telemetry produced during prompt assembly. */
export interface TavernPromptBudgetSummary {
  readonly maxContextTokens: number
  readonly availableInputTokens: number
  readonly usedTokens: number
  readonly utilization: number
  readonly trimmedFloorsCount: number
  readonly droppedWorldInfoIds: readonly string[]
  readonly droppedMemoryIds: readonly string[]
  readonly authorsNoteInjected: boolean
}

/** 供客户端调试区展示的出站请求结构与采样参数快照（不含敏感正文与密钥）。 */
export interface TavernPromptPreview {
  readonly presetId: string
  readonly presetName: string
  readonly mergeSystemMessages: boolean
  readonly promptMode: TavernPromptMode
  readonly trailingSystemCount: number
  readonly damperTriggered: boolean
  readonly authorsNoteInjected?: boolean | undefined
  readonly budgetSummary?: TavernPromptBudgetSummary | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly sampling: {
    readonly temperature?: number | undefined
    readonly topP?: number | undefined
    readonly maxTokens?: number | undefined
    readonly reasoningEffort?: string | undefined
  }
  readonly activatedWorldInfoIds: readonly string[]
  readonly activatedWorldInfoDetails?: readonly WorldInfoActivationDetail[] | undefined
  readonly activatedWritingSkillIds?: readonly string[] | undefined
  readonly activatedWritingSkillDetails?: readonly TavernWritingSkillActivationDetail[] | undefined
  readonly activeCastIds?: readonly string[] | undefined
  readonly recalledFloorNumbers?: readonly number[] | undefined
  readonly groupSpeakerCardId?: string | undefined
  readonly groupSpeakerName?: string | undefined
  readonly breakdown: TavernPromptPreviewBreakdown
  readonly totalChars: number
  readonly estimatedTokens?: number | undefined
  readonly messages: readonly TavernPromptPreviewMessage[]
}

/** 供右侧栏「酒馆状态」与底部候选项面板消费的聚合视图。 */
export interface TavernBackgroundView {
  readonly candidates: readonly TavernCandidateItem[]
  readonly candidatesTargetSeq?: number | undefined
  readonly candidatesGuidance?: string | undefined
  readonly posture: TavernPostureSnapshot | null
  readonly statuses: {
    readonly candidates?: TavernBackgroundTaskStatus | undefined
    readonly settlement?: TavernBackgroundTaskStatus | undefined
  }
  readonly settings: TavernSessionSettings
}

/** 轻量级本场景状态雷达：在场人物、激活写作技巧与章节摘要进度。 */
export interface TavernSessionRadar {
  readonly totalFloors: number
  readonly lastSummarizedFloor: number
  readonly unsummarizedFloors: number
  readonly activeCast: readonly {
    readonly id: string
    readonly name: string
    readonly relationshipStage?: string | undefined
    readonly mood?: string | undefined
    readonly location?: string | undefined
  }[]
  readonly activatedSkills: readonly {
    readonly id: string
    readonly name: string
    readonly sceneType: TavernWritingSceneType
  }[]
}

/** 手动或自动触发章节滚动摘要后的返回结果。 */
export interface TavernChapterSummaryResult {
  readonly memory: TavernMemoryEntry | null
  readonly totalFloors: number
  readonly lastSummarizedFloor: number
}

/** Classification of a contiguous diff run when comparing two swipes. */
export type TavernDiffSegmentKind = 'equal' | 'added' | 'removed'

/** A contiguous run of unchanged, inserted, or deleted text. */
export interface TavernDiffSegment {
  readonly kind: TavernDiffSegmentKind
  readonly text: string
}

/** Result of comparing two swipe texts, with mergeable segments and character stats. */
export interface TavernSwipeDiffResult {
  readonly segments: readonly TavernDiffSegment[]
  readonly addedChars: number
  readonly removedChars: number
  readonly unchangedChars: number
  readonly similarity: number
}
