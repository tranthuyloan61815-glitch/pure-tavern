/**
 * Deployment-varying Pure Tavern tunables.
 *
 * Every value here was a constant inside the engine: background timeouts, the
 * World Info prescreen threshold, sampling parameters, and the truncation lengths
 * that bound what reaches a model. They are plugin `Config` fields so a composition
 * can change them from `cordis.yml` without editing source. Protocol constants and
 * security invariants (the request-body cap, MVU path bounds) stay fixed.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/config
 */

import z from '@deepseek-ai/schemastery'

/** Tunable behavior of the Pure Tavern domain engine. */
export interface Config {
  /** How long prompt assembly waits for the previous turn's background settlement, in ms. */
  settlementWaitMs?: number
  /** How long the World Info prescreen may run before degrading to the full entry set, in ms. */
  prescreenTimeoutMs?: number
  /** Enabled non-constant World Info entry count above which the prescreen runs. */
  prescreenThreshold?: number
  /** Candidate entries the prescreen prompt may describe. */
  prescreenCatalogLimit?: number
  /** Keyword count shown per candidate entry in the prescreen prompt. */
  prescreenKeysPerEntry?: number
  /** Content characters shown per candidate entry in the prescreen prompt. */
  prescreenSnippetChars?: number
  /** Recent messages the prescreen prompt includes. */
  prescreenRecentMessages?: number
  /** Characters of recent history the prescreen prompt includes. */
  prescreenHistoryChars?: number
  /** Sampling parameters for every background model call. */
  backgroundSampling?: {
    /** Maximum output tokens for a background call. */
    maxTokens?: number
    /** Sampling temperature for a background call. */
    temperature?: number
  }
  /** Recent messages a background task reads as context. */
  backgroundRecentMessages?: number
  /** Characters kept per message in a background task's context. */
  backgroundMessageChars?: number
  /** Candidate items kept from one generation. */
  candidateLimit?: number
  /** Characters of the settled floor a background settlement reads. */
  settlementFloorChars?: number
  /** Memory entries injected into the prompt tail. */
  memoryTopN?: number
  /** Cast profiles injected into the prompt tail. */
  castTopN?: number
  /** Maximum per-scene writing skills injected per turn (0 disables). */
  writingSkillsMaxActive?: number
  /** Recent messages scanned when evaluating writing-skill triggers. */
  writingSkillsScanMessages?: number
  /** Automatically apply incremental cast updates returned by background settlement. */
  autoCastSettlement?: boolean
  /** Assistant-floor interval for automatic rolling chapter summaries (0 disables). */
  chapterSummaryInterval?: number
  /** Trailing characters of the continued floor quoted in a continue instruction. */
  continueTailChars?: number
  /** World Info scan depth used when the bound preset declares none. */
  defaultScanDepth?: number
  /** World Info recursion passes used when the bound preset declares none. */
  defaultRecursionSteps?: number
  /** Upper bound on World Info recursion passes. */
  maxRecursionSteps?: number
  /** Player-turn length below which the narrative damper scores a short turn. */
  damperShortChars?: number
  /** Player-turn length below which the narrative damper scores a brief turn. */
  damperBriefChars?: number
  /** Score at or above which the narrative damper injects its pacing constraint. */
  damperThreshold?: number
  /** Maximum dice count one `{{roll}}` or `/roll` expression may request. */
  diceLimit?: number
  /** Maximum die face count one `{{roll}}` or `/roll` expression may request. */
  diceSidesLimit?: number
  /** World Info prescreen strategy; `'local'` avoids the synchronous LLM prescreen call. */
  prescreenMode?: 'local' | 'llm'
  /** Seed cast sheets from participant cards when a session group is configured. */
  autoDiscoverCast?: boolean
  /** Maximum number of cast sheets auto-seeded from cards. */
  castMaxAutoDiscovered?: number
  /** Assistant-floor threshold for applying the first chapter summary floor. */
  firstChapterSummaryFloors?: number
}

/** Resolved configuration after schemastery defaults. */
export type ResolvedConfig = Required<{
  [K in keyof Config]: K extends 'backgroundSampling' ? Required<NonNullable<Config[K]>> : NonNullable<Config[K]>
}>

/** Service schema the Loader resolves plugin config through. */
export const ConfigSchema: z<Config, ResolvedConfig> = z.object({
  settlementWaitMs: z.number().min(0).max(600_000).default(8000),
  prescreenTimeoutMs: z.number().min(0).max(600_000).default(4000),
  prescreenThreshold: z.number().min(0).max(1_000_000).default(12),
  prescreenCatalogLimit: z.number().min(1).max(10_000).default(40),
  prescreenKeysPerEntry: z.number().min(1).max(1_000).default(6),
  prescreenSnippetChars: z.number().min(1).max(100_000).default(90),
  prescreenRecentMessages: z.number().min(1).max(10_000).default(4),
  prescreenHistoryChars: z.number().min(1).max(1_000_000).default(1200),
  backgroundSampling: z.object({
    maxTokens: z.number().min(1).max(1_000_000).default(4096),
    temperature: z.number().min(0).max(2).default(0.4),
  }).default({}),
  backgroundRecentMessages: z.number().min(1).max(10_000).default(6),
  backgroundMessageChars: z.number().min(1).max(1_000_000).default(1200),
  candidateLimit: z.number().min(1).max(1_000).default(6),
  settlementFloorChars: z.number().min(1).max(10_000_000).default(3500),
  // A negative top-N would make `slice(0, n)` drop entries from the end instead
  // of limiting the count, silently losing a memory or cast profile.
  memoryTopN: z.number().min(0).max(10_000).default(8),
  castTopN: z.number().min(0).max(10_000).default(8),
  writingSkillsMaxActive: z.number().min(0).max(5).default(2),
  writingSkillsScanMessages: z.number().min(0).max(20).default(3),
  autoCastSettlement: z.boolean().default(true),
  chapterSummaryInterval: z.number().min(0).max(200).default(10),
  continueTailChars: z.number().min(1).max(1_000_000).default(160),
  defaultScanDepth: z.number().min(0).max(10_000).default(6),
  defaultRecursionSteps: z.number().min(0).max(100).default(3),
  maxRecursionSteps: z.number().min(0).max(100).default(5),
  damperShortChars: z.number().min(0).max(100_000).default(28),
  damperBriefChars: z.number().min(0).max(100_000).default(75),
  damperThreshold: z.number().min(1).max(10_000).default(2),
  // Each die allocates a result slot, so an unbounded count allocates without
  // limit: a misconfiguration of 1e9 exhausts memory before the roll returns.
  diceLimit: z.number().min(1).max(10_000).default(50),
  diceSidesLimit: z.number().min(2).max(1_000_000).default(1000),
  prescreenMode: z.union(['local', 'llm']).default('local'),
  autoDiscoverCast: z.boolean().default(true),
  castMaxAutoDiscovered: z.number().min(0).max(50).default(8),
  firstChapterSummaryFloors: z.number().min(0).max(200).default(4),
})

/** Config values used when the engine runs without a resolved plugin config. */
export const DEFAULT_TAVERN_CONFIG: ResolvedConfig = ConfigSchema({})
