/**
 * Browser-safe pure data model types for SillyTavern character cards, presets,
 * world-info lorebooks, regex scripts, themes, quick replies, scripts, memory,
 * cast profiles, user profiles, and classic SillyTavern chat transfers.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/types
 */

/** SillyTavern Character Book entry selective logic mode. */
export type TavernWorldInfoSelectiveLogic = 0 | 1 | 2 | 3

/** SillyTavern Character Book injection position. */
export type TavernWorldInfoPosition =
  | 'before_char'
  | 'after_char'
  | 'before_an'
  | 'after_an'
  | 'at_depth'
  | number

/** Normalized SillyTavern World Info / Lorebook entry. */
export interface TavernWorldInfoEntry {
  readonly id: string
  readonly comment: string
  readonly keys: readonly string[]
  readonly secondaryKeys: readonly string[]
  readonly content: string
  readonly enabled: boolean
  readonly constant: boolean
  readonly selective: boolean
  readonly selectiveLogic: TavernWorldInfoSelectiveLogic
  readonly order: number
  readonly depth: number
  readonly position: TavernWorldInfoPosition
  readonly role: 'system' | 'user' | 'assistant'
  readonly probability: number
  readonly sticky?: number | undefined
  readonly cooldown?: number | undefined
  readonly delay?: number | undefined
  readonly scanDepth?: number | undefined
  readonly preventRecursion?: boolean | undefined
  readonly excludeRecursion?: boolean | undefined
  readonly caseSensitive?: boolean | undefined
  readonly matchWholeWords?: boolean | undefined
}

/** Named World Info book (global or card-bound). */
export interface TavernWorldInfoBook extends TavernDerivedId {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly enabled: boolean
  readonly entries: readonly TavernWorldInfoEntry[]
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * SillyTavern Regex script placement target flags.
 *
 * Values mirror SillyTavern's `regex_placement` exactly, including its gaps:
 * `4` is the retired sendAs placement and `5`/`6` are WORLD_INFO/REASONING, not
 * the 4/5/6 an earlier revision of this constant used. Importing a rule with the
 * wrong table silently reroutes world-info rules into reasoning and drops
 * markdown-display rules.
 */
export const TAVERN_REGEX_PLACEMENT = {
  /** Deprecated in SillyTavern; migrated on load to `markdownOnly` + `promptOnly`. */
  MD_DISPLAY: 0,
  USER_INPUT: 1,
  AI_OUTPUT: 2,
  SLASH_COMMAND: 3,
  WORLD_INFO: 5,
  REASONING: 6,
} as const

/**
 * Pure Tavern's own placement for rules that rewrite the outbound prompt.
 *
 * SillyTavern has no prompt-stage placement, so this value lives outside the
 * SillyTavern number space on purpose: a rule carrying it must never be exported
 * as a SillyTavern `placement`, and an imported SillyTavern rule can never
 * accidentally claim it.
 */
export const TAVERN_PROMPT_PLACEMENT = 100

/** Every placement value SillyTavern itself can produce. */
export const TAVERN_SILLYTAVERN_PLACEMENTS: readonly number[] = [
  TAVERN_REGEX_PLACEMENT.MD_DISPLAY,
  TAVERN_REGEX_PLACEMENT.USER_INPUT,
  TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
  TAVERN_REGEX_PLACEMENT.SLASH_COMMAND,
  TAVERN_REGEX_PLACEMENT.WORLD_INFO,
  TAVERN_REGEX_PLACEMENT.REASONING,
]

/** Whether a raw placement value is one SillyTavern can produce. */
export function isSillyTavernPlacement(value: number): boolean {
  return TAVERN_SILLYTAVERN_PLACEMENTS.includes(value)
}

/** Compiled-ready SillyTavern Regex transformation script. */
export interface TavernRegexRule extends TavernDerivedId {
  readonly id: string
  readonly scriptName: string
  readonly findRegex: string
  readonly replaceString: string
  readonly trimStrings: readonly string[]
  readonly placement: readonly number[]
  /**
   * Raw placement values this rule carried that SillyTavern cannot produce and
   * Pure Tavern therefore discarded on import. Recorded so a wrong enum table
   * shows up as data instead of a silently rerouted rule.
   */
  readonly droppedPlacements?: readonly number[] | undefined
  readonly disabled: boolean
  readonly markdownOnly: boolean
  readonly promptOnly: boolean
  readonly runOnEdit: boolean
  readonly substituteRegex?: 0 | 1 | 2 | undefined
  readonly minDepth?: number | null | undefined
  readonly maxDepth?: number | null | undefined
  readonly cardId?: string | undefined
}

/** Normalized SillyTavern V2/V3 Character Card data payload. */
export interface TavernCardData {
  readonly name: string
  readonly description: string
  readonly personality: string
  readonly scenario: string
  readonly first_mes: string
  readonly mes_example: string
  readonly creator_notes: string
  readonly system_prompt: string
  readonly post_history_instructions: string
  readonly alternate_greetings: readonly string[]
  readonly tags: readonly string[]
  readonly creator: string
  readonly character_version: string
  readonly character_book?: {
    readonly name?: string | undefined
    readonly entries: readonly TavernWorldInfoEntry[]
  } | undefined
  readonly extensions: Record<string, unknown>
}

/** Complete parsed character card ready for import or session binding. */
export interface TavernParsedCard {
  readonly spec: 'chara_card_v2' | 'chara_card_v3'
  readonly specVersion: string
  readonly name: string
  readonly cardRevisionId: string
  readonly greetings: readonly string[]
  readonly data: TavernCardData
  readonly worldInfoEntries: readonly TavernWorldInfoEntry[]
  readonly embeddedRegex: readonly TavernRegexRule[]
  readonly hasAvatar: boolean
}

/**
 * How a card's `cards-original` baseline was produced.
 *
 * - `'imported'`: written from the bytes that first created the card, so
 *   restoring returns the card exactly as imported.
 * - `'backfilled'`: written from the card's working copy when no import-time
 *   baseline existed, so restoring returns the state the card had when the
 *   backup was first taken — not its original import. Any edits made before
 *   that point are already in the baseline and cannot be undone.
 */
export type TavernCardBaselineKind = 'imported' | 'backfilled'

/** Stored library character card record with metadata and optional avatar path. */
export interface TavernCardRecord {
  readonly cardId: string
  readonly cardRevisionId: string
  readonly name: string
  readonly creator: string
  readonly tags: readonly string[]
  readonly greetings: readonly string[]
  readonly data: TavernCardData
  readonly worldInfoEntries: readonly TavernWorldInfoEntry[]
  readonly embeddedRegex: readonly TavernRegexRule[]
  readonly hasAvatar: boolean
  readonly createdAt: number
  readonly updatedAt: number
  /** Provenance of the `cards-original` baseline; absent when no baseline exists. */
  readonly baselineKind?: TavernCardBaselineKind | undefined
}

/** The editable subset of a stored card record. */
export interface TavernCardPatch {
  readonly name?: string | undefined
  readonly creator?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly greetings?: readonly string[] | undefined
  readonly description?: string | undefined
  readonly personality?: string | undefined
  readonly scenario?: string | undefined
  readonly system_prompt?: string | undefined
  readonly post_history_instructions?: string | undefined
  readonly mes_example?: string | undefined
  readonly creator_notes?: string | undefined
}

/** Summary view returned in card gallery listings without heavy text blobs. */
export interface TavernCardSummary {
  readonly cardId: string
  readonly cardRevisionId: string
  readonly name: string
  readonly creator: string
  readonly tags: readonly string[]
  readonly greetingCount: number
  readonly firstGreetingPreview: string
  readonly hasAvatar: boolean
  readonly worldInfoCount: number
  readonly regexCount: number
  readonly createdAt: number
  readonly updatedAt: number
  /** Provenance of this card's `cards-original` baseline; absent when none exists. */
  readonly baselineKind?: TavernCardBaselineKind | undefined
}

/** One ordered prompt entry inside a SillyTavern OpenAI/Chat Completion Preset. */
export interface TavernPresetPromptItem {
  readonly identifier: string
  readonly name: string
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
  readonly enabled: boolean
  readonly marker?: boolean | undefined
  readonly injectionPosition?: number | undefined
  readonly injectionDepth?: number | undefined
  readonly injectionOrder?: number | undefined
  readonly forbidOverrides?: boolean | undefined
}

/** Optional reasoning-effort override understood by DSH LLM adapters. */
export type TavernReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Preset sampling configuration fields mapped cleanly onto DSH LLM requests. */
export interface TavernPresetSampling {
  readonly temperature?: number | undefined
  readonly topP?: number | undefined
  readonly maxTokens?: number | undefined
  readonly presencePenalty?: number | undefined
  readonly frequencyPenalty?: number | undefined
  readonly stop?: readonly string[] | undefined
  /** Optional reasoning-effort override; omitted leaves the active model selection unchanged. */
  readonly reasoningEffort?: TavernReasoningEffort | undefined
}

/** Complete SillyTavern Preset stored in the asset library. */
export interface TavernPreset extends TavernDerivedId {
  readonly id: string
  readonly name: string
  readonly isDefault?: boolean | undefined
  readonly sampling: TavernPresetSampling
  readonly promptOrder: readonly string[]
  readonly prompts: readonly TavernPresetPromptItem[]
  readonly wiDepth?: number | undefined
  readonly wiScanDepth?: number | undefined
  readonly wiRecursive?: boolean | undefined
  /** When true, collapse leading consecutive system messages into one structured XML-tagged system message. */
  readonly mergeSystemMessages?: boolean | undefined
  /** Legacy optional field (no longer active); kept so older preset files remain readable. */
  readonly storyOutputToolCall?: boolean | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/** Visual theme preset record (CSS token variables + layout mode). */
/**
 * Id a record was written under before `safeId` derived its file stem.
 *
 * The stored `id` is the derived stem, because lookups and deletes address the
 * file by it. Two different source ids can derive one stem, so a record also
 * keeps what it was asked for; a write that would land on another record's stem
 * is refused instead of overwriting it. Absent on records written before this
 * field existed.
 */
export interface TavernDerivedId {
  readonly sourceId?: string | undefined
}

export interface TavernThemeRecord extends TavernDerivedId {
  readonly id: string
  readonly name: string
  readonly active?: boolean | undefined
  readonly mode: 'dark' | 'light'
  readonly variables: Readonly<Record<string, string>>
  readonly customCss?: string | undefined
  readonly updatedAt: number
}

/** One clickable Quick Reply / slash macro preset button. */
export interface TavernQuickReply extends TavernDerivedId {
  readonly id: string
  readonly label: string
  readonly message: string
  readonly executeOnClick?: boolean | undefined
  readonly icon?: string | undefined
  readonly order: number
}

/** One chunk inside an imported long-form story script / novel. */
export interface TavernScriptChunk {
  readonly index: number
  readonly title: string
  readonly text: string
}

/** Imported story script / novel reference with reading cursor and optional card binding. */
export interface TavernScriptRecord extends TavernDerivedId {
  readonly id: string
  readonly title: string
  readonly chunks: readonly TavernScriptChunk[]
  readonly chunkCount: number
  readonly cursorIndex: number
  readonly boundCardId?: string | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/** One memory note or rolling summary attached to a session. */
export interface TavernMemoryEntry {
  readonly id: string
  readonly sessionId: string
  readonly kind: 'summary' | 'pinned' | 'note'
  readonly title: string
  readonly content: string
  readonly floorStart?: number | undefined
  readonly floorEnd?: number | undefined
  readonly pinned: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** Named story checkpoint / save-slot bookmark anchored to a session floor. */
export interface TavernBookmark {
  readonly id: string
  readonly sessionId: string
  readonly name: string
  readonly note: string
  readonly floorNo: number
  readonly targetSeq: number
  readonly swipeIndex?: number | undefined
  readonly mvuSummary?: string | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/** Dynamic in-scene state tracked incrementally for a cast member. */
export interface TavernCastState {
  readonly mood?: string | undefined
  readonly location?: string | undefined
  readonly outfitOverride?: string | undefined
  readonly condition?: string | undefined
}

/** One incremental story milestone attached to a cast member's evolving profile. */
export interface TavernCastMilestone {
  readonly id: string
  readonly floor?: number | undefined
  readonly summary: string
  readonly createdAt: number
}

/** One secret fact tracked for progressive revelation during roleplay. */
export interface TavernCastSecret {
  readonly id: string
  readonly text: string
  readonly revealed: boolean
}

/** NPC cast sheet tracked per roleplay session. */
export interface TavernCastMember {
  readonly id: string
  readonly sessionId: string
  readonly name: string
  readonly aliases: readonly string[]
  readonly roleSummary: string
  readonly motivation: string
  readonly personality: string
  readonly appearance: string
  readonly outfit: string
  readonly speechStyle: string
  readonly relationships: string
  /** Whether this character is currently present in the active scene. */
  readonly presentInScene?: boolean | undefined
  /** Current relationship stage with the player (e.g. stranger, wary ally, confidant). */
  readonly relationshipStage?: string | undefined
  /** Incremental state overlay updated as scenes progress. */
  readonly currentState?: TavernCastState | undefined
  /** Chronological milestones accumulated during the session. */
  readonly milestones?: readonly TavernCastMilestone[] | undefined
  /** Progressive secrets distinguishing hidden vs revealed facts. */
  readonly secrets?: readonly TavernCastSecret[] | undefined
  readonly updatedAt: number
}

/** Supported scene categories for per-scene writing skills. */
export type TavernWritingSceneType =
  | 'dialogue'
  | 'combat'
  | 'mystery'
  | 'romance'
  | 'atmosphere'
  | 'crisis'
  | 'custom'

/** Reusable per-scene writing guidance injected dynamically into tail prompt context. */
export interface TavernWritingSkill extends TavernDerivedId {
  readonly id: string
  readonly name: string
  readonly sceneType: TavernWritingSceneType
  readonly description: string
  readonly triggers: readonly string[]
  readonly instructions: string
  readonly priority: number
  readonly enabled: boolean
  readonly scenarioId?: string | undefined
  readonly isBuiltin?: boolean | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/** Interview entry backing the cross-session global User Preference Profile. */
export interface TavernProfileAnswer {
  readonly id: string
  readonly topic: string
  readonly question: string
  readonly answer: string
  readonly createdAt: number
}

/** Global User Profile (strict 3-state separation: rawAnswers / draftText / confirmedText). */
export interface TavernUserProfile {
  readonly rawAnswers: readonly TavernProfileAnswer[]
  readonly draftText: string
  readonly confirmedText: string
  readonly defaultEnabledNewGames: boolean
  readonly version: number
  readonly updatedAt: number
}

/** Per-session frozen copy of the user profile so global edits do not mutate active plays. */
export interface TavernSessionProfileSnapshot {
  readonly sessionId: string
  readonly frozenVersion: number
  readonly frozenText: string
  readonly enabled: boolean
  readonly frozenAt: number
}

/** Floating Author's Note injected relative to chat tail or scenario anchor. */
export interface TavernAuthorsNote {
  readonly content: string
  readonly enabled: boolean
  readonly depth: number
  readonly role: 'system' | 'user' | 'assistant'
  readonly interval: number
  readonly position: 'in_chat' | 'before_scenario' | 'after_scenario'
  readonly updatedAt: number
}

/** Context window budget & deterministic trimming rules for long sessions. */
export interface TavernContextBudget {
  /** Max prompt + response context window in tokens (`0` disables budget trimming). */
  readonly maxContextTokens: number
  /** Tokens reserved for the assistant's completion. */
  readonly reserveResponseTokens: number
  /** Fraction of available input tokens allocated to World Info (0.05..0.8). */
  readonly worldInfoBudgetRatio: number
  /** Fraction of available input tokens allocated to session memories (0.05..0.5). */
  readonly memoryBudgetRatio: number
  /** How chat history is trimmed when over budget. */
  readonly trimStrategy: 'oldest_first' | 'keep_greeting_and_tail'
}

/** Strategy used to select the next active speaker in a multi-character group room. */
export type TavernGroupStrategy = 'natural' | 'round_robin' | 'manual' | 'random'

/** Persisted per-session multi-character group cast room configuration. */
export interface TavernGroupConfig {
  readonly sessionId: string
  readonly enabled: boolean
  readonly memberCardIds: readonly string[]
  readonly strategy: TavernGroupStrategy
  readonly talkativenessByCardId: Readonly<Record<string, number>>
  readonly mutedCardIds: readonly string[]
  readonly allowSelfResponse: boolean
  readonly nextSpeakerCardId?: string | null | undefined
  readonly lastSpeakerCardId?: string | null | undefined
  readonly updatedAt: number
}

/** Per-session persisted rich configuration (Author's Note, Context Budget, Group Cast, etc.). */
export interface TavernSessionConfigRecord {
  readonly sessionId: string
  readonly authorsNote?: TavernAuthorsNote | undefined
  readonly contextBudget?: TavernContextBudget | undefined
  readonly groupConfig?: TavernGroupConfig | undefined
  readonly autoRecallRelevantFloors?: boolean | undefined
  readonly autoRecallTopK?: number | undefined
  readonly updatedAt: number
}

/** One parsed message from an upstream SillyTavern `.jsonl` or `.json` chat export. */
export interface TavernClassicMessage {
  readonly name: string
  readonly isUser: boolean
  readonly isSystem: boolean
  readonly swipes: readonly string[]
  readonly activeSwipe: number
  readonly sendDate?: string | undefined
}

/** Parsed upstream SillyTavern chat export bundle. */
export interface TavernClassicChat {
  readonly characterName?: string | undefined
  readonly userName?: string | undefined
  readonly messages: readonly TavernClassicMessage[]
}

/** Export payload for writing standard SillyTavern `.jsonl` history. */
export interface TavernClassicChatExport {
  readonly characterName: string
  readonly userName: string
  readonly chatName?: string | undefined
  readonly messages: readonly TavernClassicMessage[]
}

/** 绑定到 DSH Workspace 的纯酒馆剧本档案，用于统管该剧本下的故事会话设定。 */
export interface TavernScenarioProfile {
  readonly workspaceId: string
  readonly title: string
  readonly synopsis: string
  readonly directory: string
  readonly defaultCardId?: string | undefined
  readonly defaultPresetId?: string | undefined
  readonly worldInfoIds: readonly string[]
  readonly regexIds: readonly string[]
  readonly scriptId?: string | undefined
  readonly creatorSessionId?: string | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * 剥离角色卡简介与开场白预览中的 `<style>`、Handlebars `{{#when}}`、`<initvar>` 等模板与协议源码。
 *
 * This is display-only: the stored card keeps every tag. Preview text cannot run
 * a template, so conditional blocks are removed whole rather than resolved —
 * a block whose tag is stripped but whose body remains would read as stray prose.
 * The scoped-block pass handles nesting and `{{#if}}`/`{{#each}}`/`{{#unless}}`/
 * `{{#with}}`/`{{#when}}`, which a single-level tag regex cannot.
 * @param raw - Card description or greeting text as stored.
 * @returns Text with template and protocol markup removed for display.
 */
export function stripTavernPreviewMarkup(raw: string): string {
  return stripScopedBlocks(
    raw
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<initvar\b[^>]*>[\s\S]*?<\/initvar>/gi, '')
      .replace(/<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi, '')
      .replace(/<\/?mvu-status\b[^>]*\/?>/gi, '')
      .replace(/\[initvar\][\s\S]*?\[\/initvar\]/gi, ''),
  )
    .replace(/\{\{(?::else|\/\/)\}\}/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Block helper names whose scoped bodies are removed from preview text. */
const SCOPED_BLOCK_NAMES = 'when|if|unless|each|with'

/** Match an opening scoped-block tag and capture its helper name. */
const SCOPED_OPEN = new RegExp(`^\\{\\{\\s*#?\\s*(${SCOPED_BLOCK_NAMES})\\b`, 'iu')
/** Match a closing scoped-block tag and capture its helper name. */
const SCOPED_CLOSE = /^\{\{\s*\/\s*(when|if|unless|each|with)\s*\}\}/iu

/**
 * Remove `{{#name …}}…{{/name}}` blocks, including mixed nesting, from preview text.
 *
 * Each pass removes the blocks that contain no further opener and re-runs, so
 * nesting resolves from the inside out. Pairing by helper name lets `{{#when}}`
 * wrap `{{#if}}`; the earlier per-name depth counter could not, because the inner
 * block's closing tag read as a new opener. An unbalanced block leaves the text
 * as written rather than half-stripped.
 * @param text - Preview text possibly containing scoped blocks.
 * @returns Text with every balanced scoped block removed.
 */
function stripScopedBlocks(text: string): string {
  let out = text
  for (let pass = 0; pass < 64; pass++) {
    const next = stripInnermostBlocks(out)
    if (next === out) return out
    out = next
  }
  return out
}

/**
 * Find the `}}` that closes a tag opened at `from`, counting nested openers.
 *
 * A plain `indexOf('}}')` stops at a nested macro's own closing braces, so an
 * argument holding a complete block — `{{#when::{{#when a}}x{{/when}}::y}}` —
 * ended the tag early and the text after it was dropped.
 * @param text - Text being scanned.
 * @param from - Index just past the opening `{{`.
 * @returns Index of the matching `}}`, or `-1` when the tag never closes.
 */
export function indexOfTagClose(text: string, from: number): number {
  let depth = 1
  let cursor = from
  for (;;) {
    const nextOpen = text.indexOf('{{', cursor)
    const nextClose = text.indexOf('}}', cursor)
    if (nextClose < 0) return -1
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      cursor = nextOpen + 2
      continue
    }
    depth -= 1
    if (depth === 0) return nextClose
    cursor = nextClose + 2
  }
}

/**
 * Remove every scoped block whose body holds no further scoped opener.
 *
 * Scans once with a helper-name stack, so a closing tag only pairs with the
 * matching opener on top of the stack; a mismatched closing tag stays literal.
 * @param text - Text to strip one level from.
 * @returns The text with this level's balanced blocks removed.
 */
function stripInnermostBlocks(text: string): string {
  const stack: { name: string; start: number }[] = []
  let out = ''
  let cursor = 0
  let at = 0
  for (;;) {
    const next = text.indexOf('{{', at)
    if (next < 0) break
    const rest = text.slice(next)
    const open = SCOPED_OPEN.exec(rest)
    if (open !== null) {
      const tagEnd = indexOfTagClose(text, next + 2)
      if (tagEnd < 0) break
      stack.push({ name: (open[1] ?? '').toLowerCase(), start: next })
      at = tagEnd + 2
      continue
    }
    const close = SCOPED_CLOSE.exec(rest)
    if (close === null || stack.at(-1)?.name !== (close[1] ?? '').toLowerCase()) {
      at = next + 1
      continue
    }
    const opener = stack.pop()
    if (opener === undefined) {
      at = next + 1
      continue
    }
    if (stack.length > 0) {
      // An outer block still wraps this one; leave it for a later pass.
      at = next + close[0].length
      continue
    }
    out += text.slice(cursor, opener.start)
    cursor = next + close[0].length
    at = cursor
  }
  // A block still open never closed. Its opener and body stay literal, but the
  // blocks that already paired keep their removal: a trailing unclosed tag must
  // not make the whole preview show its template source.
  if (stack.length > 0) {
    const unclosedFrom = stack[0]?.start ?? cursor
    return out + text.slice(Math.min(cursor, unclosedFrom))
  }
  return out + text.slice(cursor)
}
