/**
 * Incremental cast-profile prompt formatting and immutable patch merging for Pure Tavern sessions.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/cast-profile
 */

import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type {
  TavernCardRecord,
  TavernCastMember,
  TavernCastMilestone,
  TavernCastSecret,
  TavernCastState,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { TavernPostureCharacter } from './types.ts'

/** Inputs for building the in-scene / off-scene cast prompt block. */
export interface FormatIncrementalCastOptions {
  readonly cast: readonly TavernCastMember[]
  readonly recentTexts: readonly string[]
  readonly postureCharacters?: readonly TavernPostureCharacter[] | undefined
  /** Number of trailing recent texts scanned for name and alias mentions (default 4). */
  readonly scanMessages?: number | undefined
  /** Maximum number of full profiles under `[Active Cast Profiles]` (default 4). */
  readonly maxFullProfiles?: number | undefined
  /** Maximum number of compact lines under `[Off-Scene Cast Index]` (default 8). */
  readonly maxIndexProfiles?: number | undefined
  /** Maximum number of recent milestones shown per full profile (default 5). */
  readonly maxMilestonesPerChar?: number | undefined
}

/** Formatted prompt block together with the ids it includes in each section. */
export interface IncrementalCastPromptResult {
  readonly activeIds: readonly string[]
  readonly indexedIds: readonly string[]
  readonly promptBlock: string
}

/** Incremental, sparse update applied to one cast member sheet. */
export interface TavernCastIncrementalPatch {
  readonly presentInScene?: boolean | undefined
  readonly relationshipStage?: string | undefined
  readonly currentState?: TavernCastState | undefined
  readonly addMilestones?: readonly {
    readonly floor?: number | undefined
    readonly summary: string
  }[] | undefined
  readonly upsertSecrets?: readonly {
    readonly id?: string | undefined
    readonly text: string
    readonly revealed?: boolean | undefined
  }[] | undefined
}

/** Upper bound on milestones retained per cast member after a patch. */
const MAX_MILESTONES = 20

function clean(value: string | undefined): string {
  return value?.trim() ?? ''
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function findPosture(
  member: TavernCastMember,
  postures: readonly TavernPostureCharacter[],
): TavernPostureCharacter | undefined {
  const memberName = normalizeText(member.name)
  return postures.find((posture) => {
    const name = normalizeText(posture.name)
    if (name === '' || memberName === '') return false
    return name === memberName || member.aliases.some(alias => normalizeText(alias) === name)
  })
}

function isMentionedInCorpus(member: TavernCastMember, corpus: readonly string[]): boolean {
  const terms = [member.name, ...member.aliases].map(clean).filter(term => term !== '')
  if (terms.length === 0 || corpus.length === 0) return false
  const lowerCorpus = corpus.map(text => text.toLowerCase())
  return terms.some((term) => {
    const needle = term.toLowerCase()
    return lowerCorpus.some(text => text.includes(needle))
  })
}

/** Priority tier: 0 = in-scene flag, 1 = posture match, 2 = text mention, 3 = off-scene. */
type CastTier = 0 | 1 | 2 | 3

interface CastClassification {
  readonly member: TavernCastMember
  readonly tier: CastTier
  readonly posture: TavernPostureCharacter | undefined
}

function classifyCast(opts: FormatIncrementalCastOptions): readonly CastClassification[] {
  const scanMessages = Math.max(0, Math.floor(opts.scanMessages ?? 4))
  const corpus = scanMessages === 0 ? [] : opts.recentTexts.slice(-scanMessages)
  const postures = opts.postureCharacters ?? []
  return opts.cast.map((member): CastClassification => {
    const posture = findPosture(member, postures)
    let tier: CastTier = 3
    if (member.presentInScene === true) tier = 0
    else if (posture !== undefined) tier = 1
    else if (isMentionedInCorpus(member, corpus)) tier = 2
    return { member, tier, posture }
  })
}

function formatCurrentState(member: TavernCastMember, posture: TavernPostureCharacter | undefined): string {
  const state = member.currentState
  const fields: string[] = []
  const mood = clean(state?.mood)
  const postureLocation = clean(posture?.location)
  const postureOutfit = clean(posture?.outfit)
  const location = clean(state?.location) || postureLocation
  const outfit = clean(state?.outfitOverride) || postureOutfit || clean(member.outfit)
  const condition = clean(state?.condition)
  if (mood !== '') fields.push(`Mood: ${mood}`)
  if (location !== '') fields.push(`Location: ${location}`)
  if (outfit !== '') fields.push(`Outfit: ${outfit}`)
  if (condition !== '') fields.push(`Condition: ${condition}`)
  if (posture !== undefined) {
    if (postureLocation !== '' && postureLocation !== location) fields.push(`Observed Location: ${postureLocation}`)
    if (postureOutfit !== '' && postureOutfit !== outfit) fields.push(`Observed Outfit: ${postureOutfit}`)
    const postureText = clean(posture.posture)
    if (postureText !== '') fields.push(`Posture: ${postureText}`)
  }
  return fields.join('; ')
}

function formatFullProfile(
  member: TavernCastMember,
  posture: TavernPostureCharacter | undefined,
  maxMilestones: number,
): string {
  const aliases = member.aliases.map(clean).filter(alias => alias !== '')
  const header = aliases.length > 0 ? `${clean(member.name)} (${aliases.join(', ')})` : clean(member.name)
  const roleSummary = clean(member.roleSummary)
  const lines: string[] = [`- ${header}${roleSummary !== '' ? `: ${roleSummary}` : ''}`]
  const attributes: readonly (readonly [string, string | undefined])[] = [
    ['Personality', member.personality],
    ['Motivation', member.motivation],
    ['Speech Style', member.speechStyle],
    ['Relationship Stage', member.relationshipStage],
    ['Relationships', member.relationships],
  ]
  for (const [label, value] of attributes) {
    const trimmed = clean(value)
    if (trimmed !== '') lines.push(`  - ${label}: ${trimmed}`)
  }
  const currentState = formatCurrentState(member, posture)
  if (currentState !== '') lines.push(`  - Current State: ${currentState}`)

  const secrets = (member.secrets ?? []).filter(secret => clean(secret.text) !== '')
  const hidden = secrets.filter(secret => !secret.revealed)
  const revealed = secrets.filter(secret => secret.revealed)
  if (hidden.length > 0) {
    lines.push('  - [Hidden Secrets - Do NOT reveal prematurely]')
    for (const secret of hidden) lines.push(`    - ${clean(secret.text)}`)
  }
  if (revealed.length > 0) {
    lines.push('  - [Revealed Facts]')
    for (const secret of revealed) lines.push(`    - ${clean(secret.text)}`)
  }

  const milestones = maxMilestones === 0 ? [] : (member.milestones ?? []).slice(-maxMilestones)
  if (milestones.length > 0) {
    lines.push('  - [Recent Milestones]')
    for (const milestone of milestones) {
      const summary = clean(milestone.summary)
      if (summary === '') continue
      lines.push(`    - ${milestone.floor !== undefined ? `#${milestone.floor}: ` : ''}${summary}`)
    }
  }
  return lines.join('\n')
}

function formatIndexLine(member: TavernCastMember): string {
  const name = clean(member.name)
  const roleSummary = clean(member.roleSummary)
  const stage = clean(member.relationshipStage) || 'off-scene'
  return `- ${name}${roleSummary !== '' ? `: ${roleSummary}` : ''} [${stage}]`
}

/**
 * Build a compact prompt block separating active cast profiles from an off-scene name index.
 * @param opts - Cast sheets, recent floor texts, optional posture snapshot, and section caps.
 * @returns Active and indexed member ids together with the assembled prompt block.
 */
export function formatIncrementalCastPrompt(opts: FormatIncrementalCastOptions): IncrementalCastPromptResult {
  if (opts.cast.length === 0) {
    return { activeIds: [], indexedIds: [], promptBlock: '' }
  }
  const maxFullProfiles = Math.max(0, Math.floor(opts.maxFullProfiles ?? 4))
  const maxIndexProfiles = Math.max(0, Math.floor(opts.maxIndexProfiles ?? 8))
  const maxMilestonesPerChar = Math.max(0, Math.floor(opts.maxMilestonesPerChar ?? 5))
  const classified = classifyCast(opts)

  const active = classified
    .filter(entry => entry.tier < 3)
    .sort((a, b) => a.tier - b.tier || b.member.updatedAt - a.member.updatedAt)
    .slice(0, maxFullProfiles)
  const activeIds = new Set(active.map(entry => entry.member.id))
  const indexed = classified
    .filter(entry => !activeIds.has(entry.member.id))
    .sort((a, b) => b.member.updatedAt - a.member.updatedAt)
    .slice(0, maxIndexProfiles)

  const sections: string[] = []
  if (active.length > 0) {
    const profiles = active.map(entry => formatFullProfile(
      entry.member,
      entry.posture,
      maxMilestonesPerChar,
    ))
    sections.push(`[Active Cast Profiles]\n${profiles.join('\n\n')}`)
  }
  if (indexed.length > 0) {
    const lines = indexed.map(entry => formatIndexLine(entry.member))
    sections.push(`[Off-Scene Cast Index]\n${lines.join('\n')}`)
  }
  return {
    activeIds: active.map(entry => entry.member.id),
    indexedIds: indexed.map(entry => entry.member.id),
    promptBlock: sections.join('\n\n'),
  }
}

function mergeCastState(
  base: TavernCastState | undefined,
  overlay: TavernCastState | undefined,
): TavernCastState | undefined {
  const updates: { -readonly [K in keyof TavernCastState]?: string } = {}
  if (overlay !== undefined) {
    for (const key of ['mood', 'location', 'outfitOverride', 'condition'] as const) {
      const value = clean(overlay[key])
      if (value !== '') updates[key] = value
    }
  }
  if (Object.keys(updates).length === 0) return base
  return { ...base, ...updates }
}

function mergeMilestones(
  base: readonly TavernCastMilestone[] | undefined,
  additions: TavernCastIncrementalPatch['addMilestones'],
  memberId: string,
  now: number,
): readonly TavernCastMilestone[] | undefined {
  if (base === undefined && (additions === undefined || additions.length === 0)) return undefined
  const existing = base ?? []
  const seen = new Set(existing.map(milestone => normalizeText(milestone.summary)))
  const appended: TavernCastMilestone[] = []
  for (const [index, addition] of (additions ?? []).entries()) {
    const summary = clean(addition.summary)
    const key = normalizeText(summary)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    appended.push({
      id: `${memberId}:milestone:${now}:${index}`,
      ...(addition.floor !== undefined ? { floor: addition.floor } : {}),
      summary,
      createdAt: now,
    })
  }
  if (appended.length === 0 && existing.length <= MAX_MILESTONES) return base
  return [...existing, ...appended].slice(-MAX_MILESTONES)
}

function mergeSecrets(
  base: readonly TavernCastSecret[] | undefined,
  upserts: TavernCastIncrementalPatch['upsertSecrets'],
  now: number,
): readonly TavernCastSecret[] | undefined {
  if (upserts === undefined || upserts.length === 0) return base
  let next: TavernCastSecret[] | undefined
  for (const [index, item] of upserts.entries()) {
    const text = clean(item.text)
    if (text === '') continue
    const id = clean(item.id)
    const key = normalizeText(text)
    const current = next ?? base ?? []
    const matched = current.find(secret =>
      (id !== '' && secret.id === id) || normalizeText(secret.text) === key)
    if (matched !== undefined) {
      const updated: TavernCastSecret = {
        ...matched,
        ...(item.revealed !== undefined ? { revealed: item.revealed } : {}),
      }
      next = current.map(secret => secret === matched ? updated : secret)
    } else {
      next = [
        ...current,
        {
          id: id !== '' ? id : `secret:${now}:${index}`,
          text,
          revealed: item.revealed ?? false,
        },
      ]
    }
  }
  return next ?? base
}

/**
 * Apply a sparse incremental patch to a cast member without mutating the input.
 * @param member - Existing cast member sheet.
 * @param patch - Fields to overlay, append, or upsert.
 * @param now - Timestamp stamped on the returned sheet and new entries (default `Date.now()`).
 * @returns A new cast member sheet with merged state, milestones, secrets, and metadata.
 */
export function applyCastIncrementalPatch(
  member: TavernCastMember,
  patch: TavernCastIncrementalPatch,
  now: number = Date.now(),
): TavernCastMember {
  const currentState = mergeCastState(member.currentState, patch.currentState)
  const milestones = mergeMilestones(member.milestones, patch.addMilestones, member.id, now)
  const secrets = mergeSecrets(member.secrets, patch.upsertSecrets, now)
  const relationshipStage = clean(patch.relationshipStage)
  return {
    ...member,
    ...(patch.presentInScene !== undefined ? { presentInScene: patch.presentInScene } : {}),
    ...(relationshipStage !== '' ? { relationshipStage } : {}),
    ...(currentState !== undefined ? { currentState } : {}),
    ...(milestones !== undefined ? { milestones } : {}),
    ...(secrets !== undefined ? { secrets } : {}),
    updatedAt: now,
  }
}

function firstNonEmptyLine(text: string | undefined): string {
  for (const line of (text ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.slice(0, 140)
  }
  return ''
}

/**
 * Build a clean initial cast sheet from a library character card.
 * @param card - Card record whose name, description, creator notes, and personality seed the sheet.
 * @param now - Timestamp stamped on the sheet (default `Date.now()`).
 * @returns A new cast member sheet with `card:<cardId>` identity and all required fields.
 */
export function buildSeedCastMemberFromCard(
  card: TavernCardRecord,
  now: number = Date.now(),
): TavernCastMember {
  return {
    id: `card:${card.cardId}`,
    sessionId: '',
    name: card.name.trim() || card.cardId,
    aliases: [],
    roleSummary: firstNonEmptyLine(card.data.description) || firstNonEmptyLine(card.data.creator_notes),
    motivation: '',
    personality: card.data.personality.trim().slice(0, 240),
    appearance: '',
    outfit: '',
    speechStyle: '',
    relationships: '',
    presentInScene: true,
    relationshipStage: '',
    updatedAt: now,
  }
}

/**
 * Seed cast sheets for cards that are not yet represented in a session's cast.
 * Existing sheets are never overwritten; empty-named cards are skipped.
 * @param assetStore - Store owning the session cast records.
 * @param sessionId - Session whose cast is seeded.
 * @param cards - Cards to consider for seeding.
 * @param now - Timestamp stamped on newly seeded sheets (default `Date.now()`).
 * @returns The full cast list after seeding.
 */
export async function ensureCardsSeededInCast(
  assetStore: Pick<TavernAssetStore, 'listCast' | 'upsertCastMember'>,
  sessionId: string,
  cards: readonly TavernCardRecord[],
  now: number = Date.now(),
): Promise<readonly TavernCastMember[]> {
  const existing = await assetStore.listCast(sessionId)
  const result: TavernCastMember[] = [...existing]
  const seenIds = new Set(existing.map(member => member.id))
  const seenNames = new Set(existing.flatMap(member => [member.name, ...member.aliases]).map(normalizeText))
  for (const card of cards) {
    if (card.name.trim() === '') continue
    const seed = buildSeedCastMemberFromCard(card, now)
    if (seenIds.has(seed.id) || seenNames.has(normalizeText(seed.name))) continue
    const saved = await assetStore.upsertCastMember(sessionId, seed)
    result.push(saved)
    seenIds.add(saved.id)
    seenNames.add(normalizeText(saved.name))
  }
  return result
}
