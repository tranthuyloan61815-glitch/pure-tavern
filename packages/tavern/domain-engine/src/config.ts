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
}

/** Resolved configuration after schemastery defaults. */
export type ResolvedConfig = Required<{
  [K in keyof Config]: K extends 'backgroundSampling' ? Required<NonNullable<Config[K]>> : NonNullable<Config[K]>
}>

/** Service schema the Loader resolves plugin config through. */
export const ConfigSchema: z<Config, ResolvedConfig> = z.object({
  settlementWaitMs: z.number().default(8000),
  prescreenTimeoutMs: z.number().default(4000),
  prescreenThreshold: z.number().default(12),
  prescreenCatalogLimit: z.number().default(40),
  prescreenKeysPerEntry: z.number().default(6),
  prescreenSnippetChars: z.number().default(90),
  prescreenRecentMessages: z.number().default(4),
  prescreenHistoryChars: z.number().default(1200),
  backgroundSampling: z.object({
    maxTokens: z.number().default(1200),
    temperature: z.number().default(0.4),
  }).default({}),
  backgroundRecentMessages: z.number().default(6),
  backgroundMessageChars: z.number().default(1200),
  candidateLimit: z.number().default(6),
  settlementFloorChars: z.number().default(3500),
  memoryTopN: z.number().default(8),
  castTopN: z.number().default(8),
  continueTailChars: z.number().default(160),
  defaultScanDepth: z.number().default(6),
  defaultRecursionSteps: z.number().default(3),
  maxRecursionSteps: z.number().default(5),
  damperShortChars: z.number().default(28),
  damperBriefChars: z.number().default(75),
  damperThreshold: z.number().default(2),
  diceLimit: z.number().default(50),
  diceSidesLimit: z.number().default(1000),
})

/** Config values used when the engine runs without a resolved plugin config. */
export const DEFAULT_TAVERN_CONFIG: ResolvedConfig = ConfigSchema({})
