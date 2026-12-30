/**
 * SillyTavern OpenAI/Chat Completion Preset compiler, sampling parameter adapter,
 * and Narrative Damper (`evaluateNarrativeDamper` using safe `escapeRegExpLiteral`).
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/preset-engine
 */

import { DEFAULT_TAVERN_CONFIG } from './config.ts'
import { expandDynamicMacros } from './macro-slash.ts'
import { escapeRegExpLiteral } from './regex-engine.ts'
import type {
  NarrativeDamperResult,
  TavernPreset,
  TavernPresetSampling,
  TavernReasoningEffort,
  TavernWorldInfoEntry,
} from './types.ts'

const ALLOWED_REASONING_EFFORTS: ReadonlySet<TavernReasoningEffort> = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
])

/** Inputs interpolated into ordered preset slots during request compilation. */
export interface CompilePresetInput {
  readonly preset: TavernPreset
  readonly charName: string
  readonly userName: string
  readonly charDescription: string
  readonly charPersonality: string
  readonly scenario: string
  readonly personaDescription: string
  readonly dialogueExamples: string
  readonly worldInfoBefore: string
  readonly worldInfoAfter: string
  readonly postHistoryCardInstructions: string
  readonly mvuSummary?: string | undefined
  readonly vars?: Record<string, unknown> | undefined
  /** Wrap card and lorebook slots in explicit XML section tags (used when merging system messages). */
  readonly structuredTags?: boolean | undefined
}

/** Compiled preset prompt placement slices separated around chat history. */
export interface CompiledPresetSegments {
  readonly preHistory: readonly { readonly role: 'system' | 'user' | 'assistant'; readonly text: string }[]
  readonly postHistory: readonly { readonly role: 'system' | 'user' | 'assistant'; readonly text: string }[]
}

/**
 * Detect high-velocity action skipping or user impersonation risk in short/imperative
 * player turns and construct a concise continuity damper hint when needed.
 * Uses `escapeRegExpLiteral(userName)` so regex metacharacters in usernames are safe.
 *
 * @param userInput - Latest user message text.
 * @param userName - Active user display name.
 * @param config - Tunable damper thresholds; omitted values keep the defaults.
 * @returns Pacing score and optional anti-godmodding damper injection text.
 */
export function evaluateNarrativeDamper(
  userInput: string,
  userName: string = 'User',
  config: { damperShortChars: number; damperBriefChars: number; damperThreshold: number } = DEFAULT_TAVERN_CONFIG,
): NarrativeDamperResult {
  const input = userInput.trim()
  const escapedUser = escapeRegExpLiteral(userName || 'User')
  const quoted = /[「『"“'][\s\S]*?[」』"”']/u.test(input)
  const dialoguePrefix = new RegExp(`^(?:${escapedUser}|我|I|You)\\s*[：:]`, 'imu').test(input)
  const userDialogueSignal = quoted || dialoguePrefix
  const actionPattern = [
    '(?:\\*[^*]+\\*|[（(][^）)]+[）)]|',
    '(?:转身|走|跑|看|拿|递|拔|推|拉|笑|叹|抬头|点头|开口|说道|问道|sit|walk|look|reach|smile|sigh|nod|speak|ask))',
  ].join('')
  const userActionSignal = new RegExp(actionPattern, 'iu').test(input)

  let score = 0
  if (input.length > 0 && input.length <= config.damperShortChars) score += 2
  else if (input.length <= config.damperBriefChars) score += 1
  if (/[？?！!。…]$/u.test(input) && !userActionSignal) score += 1
  if (quoted && !userActionSignal) score += 1

  const shouldInject = score >= config.damperThreshold
  const injectionText = shouldInject
    ? '[Narrative Pacing Constraint: Write at an unhurried, tactile micro-beat pace. '
      + `Do NOT speak, decide, or act on behalf of ${userName}. `
      + `Pause cleanly for ${userName}'s response before advancing major plot turns.]`
    : ''

  return {
    shouldInject,
    reason: shouldInject ? 'short_or_open_prompt' : 'normal',
    score,
    userActionSignal,
    userDialogueSignal,
    injectionText,
  }
}

/**
 * Build pre-history and post-history system/role blocks from an ordered SillyTavern preset.
 * @param input - Preset definition + resolved card/world-info markers.
 * @returns Clean non-empty system/user/assistant blocks split before and after chatHistory.
 */
export function compilePresetSegments(input: CompilePresetInput): CompiledPresetSegments {
  const macroCtx = {
    charName: input.charName,
    userName: input.userName,
    persona: input.personaDescription,
    scenario: input.scenario,
    personality: input.charPersonality,
    description: input.charDescription,
    vars: input.vars,
  }

  const wrapSection = (tag: string, legacyHeader: string, body: string): string => {
    if (!body) return ''
    return input.structuredTags ? `<${tag}>\n${body}\n</${tag}>` : `${legacyHeader}\n${body}`
  }

  const markerMap: Record<string, string> = {
    worldInfoBefore: input.structuredTags && input.worldInfoBefore
      ? `<lorebook_before>\n${input.worldInfoBefore}\n</lorebook_before>`
      : input.worldInfoBefore,
    charDescription: wrapSection('character_description', `[Character: ${input.charName}]`, input.charDescription),
    charPersonality: wrapSection('character_personality', '[Personality]', input.charPersonality),
    scenario: wrapSection('opening_scenario', '[Scenario]', input.scenario),
    personaDescription: wrapSection('user_persona', `[User Persona: ${input.userName}]`, input.personaDescription),
    worldInfoAfter: input.structuredTags && input.worldInfoAfter
      ? `<lorebook_after>\n${input.worldInfoAfter}\n</lorebook_after>`
      : input.worldInfoAfter,
    dialogueExamples: wrapSection('style_examples', '[Example Dialogue]', input.dialogueExamples),
    chatHistory: '',
  }

  const byId = new Map(input.preset.prompts.map(p => [p.identifier, p]))
  const order = input.preset.promptOrder.length > 0
    ? input.preset.promptOrder
    : input.preset.prompts.map(p => p.identifier)

  const preHistory: Array<{ role: 'system' | 'user' | 'assistant'; text: string }> = []
  const postHistory: Array<{ role: 'system' | 'user' | 'assistant'; text: string }> = []
  let seenHistory = false

  for (const id of order) {
    if (id === 'chatHistory') {
      seenHistory = true
      continue
    }
    const item = byId.get(id)
    if (item !== undefined && !item.enabled) continue

    const rawText = item?.marker || item === undefined
      ? (markerMap[id] ?? '')
      : (item.content || markerMap[id] || '')
    const expanded = expandDynamicMacros(rawText, macroCtx).trim()
    if (!expanded) continue

    const bucket = seenHistory ? postHistory : preHistory
    bucket.push({ role: item?.role ?? 'system', text: expanded })
  }

  if (input.postHistoryCardInstructions.trim() !== '') {
    postHistory.push({
      role: 'system',
      text: expandDynamicMacros(input.postHistoryCardInstructions.trim(), macroCtx),
    })
  }
  if (input.mvuSummary && input.mvuSummary.trim() !== '') {
    postHistory.push({
      role: 'system',
      text: input.mvuSummary.trim(),
    })
  }

  return { preHistory, postHistory }
}

/**
 * Filter numeric sampling parameters defined on a Preset without clobbering undefined defaults.
 * @param sampling - Preset sampling settings.
 * @returns Clean partial DSH call overrides (`temperature`, `topP`, `maxTokens`, `stop`, `reasoningEffort`).
 */
export function extractPresetSamplingOverrides(sampling: TavernPresetSampling): {
  readonly temperature?: number
  readonly topP?: number
  readonly maxTokens?: number
  readonly stop?: readonly string[]
  readonly reasoningEffort?: TavernReasoningEffort
} {
  const stopList = Array.isArray(sampling.stop)
    ? sampling.stop.filter((entry): entry is string => typeof entry === 'string')
    : []
  const effort = typeof sampling.reasoningEffort === 'string'
    && ALLOWED_REASONING_EFFORTS.has(sampling.reasoningEffort)
    ? sampling.reasoningEffort
    : undefined
  return {
    ...(typeof sampling.temperature === 'number' && Number.isFinite(sampling.temperature)
      ? { temperature: sampling.temperature } : {}),
    ...(typeof sampling.topP === 'number' && Number.isFinite(sampling.topP)
      ? { topP: sampling.topP } : {}),
    ...(typeof sampling.maxTokens === 'number' && Number.isFinite(sampling.maxTokens) && sampling.maxTokens > 0
      ? { maxTokens: Math.floor(sampling.maxTokens) } : {}),
    ...(stopList.length > 0 ? { stop: stopList } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  }
}

/**
 * Collect merged World Info entries combining global enabled books and active card book entries.
 *
 * Card entries win an exact `id` match, because a card's embedded lorebook is the
 * version bound to the running session. An id shared by entries with *different*
 * content is not a real match: independently authored books number their entries
 * from zero, so a card book and a global book routinely both carry `wi-0`. Silently
 * dropping the loser there loses the whole global book, so such a collision keeps
 * both entries by renaming the later one.
 * @param globalEntries - Entries from globally enabled and scenario-bound World Info books.
 * @param cardEntries - Entries embedded in the active character card.
 * @returns Card entries first, then global entries, each with a unique id.
 */
export function mergeWorldInfoEntries(
  globalEntries: readonly TavernWorldInfoEntry[],
  cardEntries: readonly TavernWorldInfoEntry[],
): TavernWorldInfoEntry[] {
  const byId = new Map<string, TavernWorldInfoEntry>()
  const merged: TavernWorldInfoEntry[] = []
  for (const entry of [...cardEntries, ...globalEntries]) {
    const existing = byId.get(entry.id)
    if (existing === undefined) {
      byId.set(entry.id, entry)
      merged.push(entry)
      continue
    }
    if (existing.content === entry.content && existing.keys.join('\u0000') === entry.keys.join('\u0000')) continue
    let suffix = 2
    let renamed = `${entry.id}#${String(suffix)}`
    while (byId.has(renamed)) {
      suffix += 1
      renamed = `${entry.id}#${String(suffix)}`
    }
    const renamedEntry: TavernWorldInfoEntry = { ...entry, id: renamed }
    byId.set(renamed, renamedEntry)
    merged.push(renamedEntry)
  }
  return merged
}
