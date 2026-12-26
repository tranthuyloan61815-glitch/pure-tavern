/**
 * Multi-character group cast room director: config normalization, deterministic
 * speaker selection, and compact cast prompt blocks.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/group-chat
 */

import type {
  TavernCardRecord,
  TavernGroupConfig,
  TavernGroupStrategy,
} from '@deepseek-ai/dsh-tavern-asset-library/types'

export type { TavernGroupConfig, TavernGroupStrategy }

/** Chosen speaker together with the rule that selected them. */
export interface GroupSpeakerSelectionResult {
  readonly speakerCardId: string | null
  readonly speakerName: string | null
  readonly reason:
    | 'manual_override'
    | 'mention'
    | 'round_robin'
    | 'natural_talkativeness'
    | 'random'
    | 'none'
}

/** Inputs for choosing the next group speaker. */
export interface SelectNextGroupSpeakerOptions {
  readonly config: TavernGroupConfig
  readonly cards: readonly TavernCardRecord[]
  readonly latestUserText: string
  readonly turnSeed?: number | undefined
}

/** Inputs for building the group scene cast prompt block. */
export interface BuildGroupCastPromptBlockOptions {
  readonly speakerCard: TavernCardRecord
  readonly otherMembers: readonly TavernCardRecord[]
  readonly mutedCardIds?: readonly string[] | undefined
}

/** Supported group director strategies in priority order of validation. */
const GROUP_STRATEGIES: readonly TavernGroupStrategy[] = ['natural', 'round_robin', 'manual', 'random']

/** Floor applied to talkativeness weights so quiet members can still speak. */
const MIN_TALKATIVENESS = 0.05

/** Maximum other members listed in the group cast prompt block. */
const MAX_OTHER_MEMBERS = 8

/** Maximum characters of each one-line member summary. */
const MAX_SUMMARY_CHARS = 160

function clean(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function dedupeIds(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values ?? []) {
    const id = clean(value)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function clampUnit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0.5
  return Math.min(1, Math.max(0, value))
}

function isStrategy(value: unknown): value is TavernGroupStrategy {
  return typeof value === 'string' && (GROUP_STRATEGIES as readonly string[]).includes(value)
}

/**
 * Create a disabled group cast room configuration for a session.
 * @param sessionId - Session the configuration belongs to.
 * @param now - Creation timestamp (defaults to `Date.now()`).
 * @returns A normalized default configuration.
 */
export function createDefaultGroupConfig(sessionId: string, now: number = Date.now()): TavernGroupConfig {
  return {
    sessionId,
    enabled: false,
    memberCardIds: [],
    strategy: 'natural',
    talkativenessByCardId: {},
    mutedCardIds: [],
    allowSelfResponse: false,
    nextSpeakerCardId: null,
    lastSpeakerCardId: null,
    updatedAt: now,
  }
}

/**
 * Merge a sparse patch onto a base group configuration and normalize all fields.
 * @param sessionId - Session id stamped on the returned configuration.
 * @param patch - Fields to override; omitted fields fall back to `base` or defaults.
 * @param base - Existing configuration, when updating one.
 * @returns A new normalized configuration without mutating `patch` or `base`.
 */
export function normalizeGroupConfig(
  sessionId: string,
  patch: Partial<TavernGroupConfig>,
  base?: TavernGroupConfig | null,
): TavernGroupConfig {
  const defaults = base ?? createDefaultGroupConfig(sessionId, patch.updatedAt ?? Date.now())
  const memberCardIds = dedupeIds(patch.memberCardIds ?? defaults.memberCardIds)
  const mutedCardIds = dedupeIds(patch.mutedCardIds ?? defaults.mutedCardIds)
  const rawWeights = patch.talkativenessByCardId ?? defaults.talkativenessByCardId
  const talkativenessByCardId: Record<string, number> = {}
  for (const [cardId, value] of Object.entries(rawWeights)) {
    const id = clean(cardId)
    if (id !== '') talkativenessByCardId[id] = clampUnit(value)
  }
  const strategy = isStrategy(patch.strategy) ? patch.strategy
    : isStrategy(defaults.strategy) ? defaults.strategy : 'natural'
  const nextSpeakerCardId = patch.nextSpeakerCardId !== undefined
    ? patch.nextSpeakerCardId
    : defaults.nextSpeakerCardId
  const lastSpeakerCardId = patch.lastSpeakerCardId !== undefined
    ? patch.lastSpeakerCardId
    : defaults.lastSpeakerCardId
  return {
    sessionId,
    enabled: patch.enabled ?? defaults.enabled,
    memberCardIds,
    strategy,
    talkativenessByCardId,
    mutedCardIds,
    allowSelfResponse: patch.allowSelfResponse ?? defaults.allowSelfResponse,
    ...(nextSpeakerCardId !== undefined ? { nextSpeakerCardId } : {}),
    ...(lastSpeakerCardId !== undefined ? { lastSpeakerCardId } : {}),
    updatedAt: patch.updatedAt ?? defaults.updatedAt,
  }
}

/** Deterministic 32-bit FNV-1a hash over a string. */
function hashString(text: string, seed: number): number {
  let hash = (2166136261 ^ seed) >>> 0
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619) >>> 0
  }
  return hash >>> 0
}

/** Deterministic uniform uint32 from text and a turn seed. */
function deterministicSeed(text: string, turnSeed: number): number {
  return hashString(text, turnSeed | 0)
}

/** Escape a card name for use inside a case-insensitive regex. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Find the first eligible card explicitly named in the user text. */
function findMentionedCard(
  eligible: readonly TavernCardRecord[],
  latestUserText: string,
  preferAtPrefix: boolean,
): TavernCardRecord | null {
  const lowerText = latestUserText.toLowerCase()
  const candidates = eligible
    .map(card => ({ card, name: clean(card.name) }))
    .filter(entry => entry.name !== '')
    .sort((a, b) => b.name.length - a.name.length)
  const atMatches = candidates.filter((entry) => {
    const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}_])@${escapeRegExp(entry.name)}(?![\\p{L}\\p{N}_])`, 'iu')
    return pattern.test(lowerText)
  })
  if (atMatches.length > 0) return atMatches[0]?.card ?? null
  if (preferAtPrefix) return null
  const bareMatches = candidates.filter((entry) => {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(entry.name)}(?![\\p{L}\\p{N}_])`, 'iu')
    return pattern.test(lowerText)
  })
  return bareMatches[0]?.card ?? null
}

/**
 * Choose the next group speaker with deterministic priority: explicit override,
 * user mention, then strategy-specific selection.
 * @param opts - Group configuration, available card records, latest user text, and optional seed.
 * @returns The selected speaker's card id and name, or `none` when no member is eligible.
 */
export function selectNextGroupSpeaker(opts: SelectNextGroupSpeakerOptions): GroupSpeakerSelectionResult {
  const { config, cards, latestUserText } = opts
  const muted = new Set(config.mutedCardIds)
  const eligible = config.memberCardIds
    .map(cardId => cards.find(card => card.cardId === cardId))
    .filter((card): card is TavernCardRecord => card !== undefined && !muted.has(card.cardId))
  if (eligible.length === 0) {
    return { speakerCardId: null, speakerName: null, reason: 'none' }
  }
  const byCardId = (cardId: string | null | undefined): TavernCardRecord | undefined =>
    cardId === null || cardId === undefined ? undefined : eligible.find(card => card.cardId === cardId)

  const override = byCardId(config.nextSpeakerCardId)
  if (override !== undefined) {
    return { speakerCardId: override.cardId, speakerName: override.name, reason: 'manual_override' }
  }

  if (config.strategy === 'natural' || config.strategy === 'manual') {
    const mentioned = findMentionedCard(eligible, latestUserText, false)
    if (mentioned !== null) {
      return { speakerCardId: mentioned.cardId, speakerName: mentioned.name, reason: 'mention' }
    }
  }

  const lastSpeaker = byCardId(config.lastSpeakerCardId)
  const pool = lastSpeaker !== undefined && !config.allowSelfResponse && eligible.length > 1
    ? eligible.filter(card => card.cardId !== lastSpeaker.cardId)
    : eligible

  let chosen: TavernCardRecord | undefined
  let reason: GroupSpeakerSelectionResult['reason'] = 'none'
  if (config.strategy === 'round_robin') {
    const lastIndex = lastSpeaker === undefined ? -1 : eligible.findIndex(card => card.cardId === lastSpeaker.cardId)
    const nextCard = eligible[(lastIndex + 1) % eligible.length]
    chosen = (nextCard !== undefined ? pool.find(card => card.cardId === nextCard.cardId) : undefined) ?? pool[0]
    reason = 'round_robin'
  } else if (config.strategy === 'manual') {
    chosen = pool[0]
    reason = 'manual_override'
  } else {
    const seed = deterministicSeed(latestUserText, opts.turnSeed ?? 0)
    if (config.strategy === 'natural') {
      const weights = pool.map((card) => {
        const raw = config.talkativenessByCardId[card.cardId]
        return Math.max(MIN_TALKATIVENESS, clampUnit(raw))
      })
      const total = weights.reduce((sum, weight) => sum + weight, 0)
      let cursor = (seed / 4294967296) * total
      let index = 0
      for (; index < weights.length - 1; index++) {
        cursor -= weights[index] ?? 0
        if (cursor < 0) break
      }
      chosen = pool[index]
      reason = 'natural_talkativeness'
    } else {
      chosen = pool[seed % pool.length]
      reason = 'random'
    }
  }

  if (chosen === undefined) {
    return { speakerCardId: null, speakerName: null, reason: 'none' }
  }
  return { speakerCardId: chosen.cardId, speakerName: chosen.name, reason }
}

/**
 * Build a concise prompt block naming the active speaker and up to eight other
 * active (non-muted) cast members with one-line personality summaries.
 * @param opts - Active speaker card, other member cards, and optional muted card ids.
 * @returns A formatted `[Group Scene Cast & Active Speaker]` prompt block.
 */
export function buildGroupCastPromptBlock(opts: BuildGroupCastPromptBlockOptions): string {
  const muted = new Set(opts.mutedCardIds ?? [])
  const others = opts.otherMembers
    .filter(card => card.cardId !== opts.speakerCard.cardId && !muted.has(card.cardId))
    .slice(0, MAX_OTHER_MEMBERS)
    .map((card) => {
      const raw = clean(card.data.personality) || clean(card.data.description)
      const summary = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS)
      return `- ${clean(card.name)}: ${summary}`
    })
  const lines = [
    '[Group Scene Cast & Active Speaker]',
    `Active speaker: ${clean(opts.speakerCard.name)}. Reply primarily as ${clean(opts.speakerCard.name)}.`,
  ]
  if (others.length > 0) {
    lines.push('Other active members:', ...others)
  }
  return lines.join('\n')
}
