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
export interface TavernWorldInfoBook {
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
export interface TavernRegexRule {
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

/** Preset sampling configuration fields mapped cleanly onto DSH LLM requests. */
export interface TavernPresetSampling {
  readonly temperature?: number | undefined
  readonly topP?: number | undefined
  readonly maxTokens?: number | undefined
  readonly presencePenalty?: number | undefined
  readonly frequencyPenalty?: number | undefined
  readonly stop?: readonly string[] | undefined
}

/** Complete SillyTavern Preset stored in the asset library. */
export interface TavernPreset {
  readonly id: string
  readonly name: string
  readonly isDefault?: boolean | undefined
  readonly sampling: TavernPresetSampling
  readonly promptOrder: readonly string[]
  readonly prompts: readonly TavernPresetPromptItem[]
  readonly wiDepth?: number | undefined
  readonly wiScanDepth?: number | undefined
  readonly wiRecursive?: boolean | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/** Visual theme preset record (CSS token variables + layout mode). */
export interface TavernThemeRecord {
  readonly id: string
  readonly name: string
  readonly active?: boolean | undefined
  readonly mode: 'dark' | 'light'
  readonly variables: Readonly<Record<string, string>>
  readonly customCss?: string | undefined
  readonly updatedAt: number
}

/** One clickable Quick Reply / slash macro preset button. */
export interface TavernQuickReply {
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
export interface TavernScriptRecord {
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

/** Match an opening scoped-block tag at the very start of a slice. */
const SCOPED_OPEN = new RegExp(`^\\{\\{\\s*#?\\s*(?:${SCOPED_BLOCK_NAMES})\\b`, 'iu')

/**
 * Remove `{{#name …}}…{{/name}}` blocks, including nested ones, from preview text.
 *
 * Scans tag positions and tracks depth so an inner block pairs with its own
 * closing tag; an unbalanced block is left as written rather than guessed at.
 * @param text - Preview text possibly containing scoped blocks.
 * @returns Text with every balanced scoped block removed.
 */
function stripScopedBlocks(text: string): string {
  let out = text
  // Remove innermost blocks first; each pass clears at least one.
  for (let pass = 0; pass < 32; pass++) {
    const next = stripOnePass(out)
    if (next === out) return out
    out = next
  }
  return out
}

/** Remove every scoped block that contains no nested scoped block. */
function stripOnePass(text: string): string {
  let out = ''
  let cursor = 0
  for (;;) {
    const openAt = indexOfTag(text, SCOPED_OPEN, cursor)
    if (openAt < 0) return out + text.slice(cursor)
    const openEnd = text.indexOf('}}', openAt)
    if (openEnd < 0) return out + text.slice(cursor)
    const nameMatch = /^\{\{\s*#?\s*([A-Za-z]+)/u.exec(text.slice(openAt))
    const name = nameMatch?.[1] ?? ''
    const closePattern = new RegExp(`^\\{\\{\\s*\\/\\s*${name}\\s*\\}\\}`, 'iu')

    let depth = 1
    let scan = openEnd + 2
    let closeStart = -1
    let closeEnd = -1
    let hasNested = false
    for (;;) {
      const nextOpen = indexOfTag(text, SCOPED_OPEN, scan)
      const nextClose = indexOfTag(text, closePattern, scan)
      if (nextClose < 0) break
      if (nextOpen >= 0 && nextOpen < nextClose) {
        hasNested = true
        const nestedEnd = text.indexOf('}}', nextOpen)
        if (nestedEnd < 0) break
        depth += 1
        scan = nestedEnd + 2
        continue
      }
      depth -= 1
      if (depth === 0) {
        closeStart = nextClose
        closeEnd = nextClose + (closePattern.exec(text.slice(nextClose))?.[0].length ?? 0)
        break
      }
      scan = nextClose + 2
    }

    if (closeStart < 0) return out + text.slice(cursor)
    if (hasNested) {
      // Not innermost; emit up to the opening tag and continue inside its body.
      out += text.slice(cursor, openEnd + 2)
      cursor = openEnd + 2
      continue
    }
    out += text.slice(cursor, openAt)
    cursor = closeEnd
  }
}

/**
 * Find the next occurrence of an anchored tag pattern at or after `from`.
 *
 * `RegExp.exec` with `^` only matches the start of the string it is given, so
 * each candidate `{{` position is tested individually.
 * @param text - Text to search.
 * @param pattern - Anchored tag pattern.
 * @param from - Index to start searching from.
 * @returns Index of the tag, or `-1` when no occurrence follows.
 */
function indexOfTag(text: string, pattern: RegExp, from: number): number {
  let at = text.indexOf('{{', from)
  while (at >= 0) {
    if (pattern.test(text.slice(at))) return at
    at = text.indexOf('{{', at + 1)
  }
  return -1
}
