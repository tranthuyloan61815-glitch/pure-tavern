/**
 * Portable `.tavern-scenario.json` bundles and global library backup/restore for
 * Pure Tavern assets.
 *
 * Bundles carry one scenario's linked card, preset, world-info books, regex
 * rules, scenario-scoped writing skills, and story script. Library backups carry
 * the global asset collections and optional user profile. Every import creates
 * fresh ids so restoring a bundle or backup never overwrites unrelated assets.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/scenario-bundle
 */

import { randomUUID } from 'node:crypto'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { MAX_CARD_AVATAR_BYTES } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import type {
  TavernCardData,
  TavernPreset,
  TavernPresetPromptItem,
  TavernPresetSampling,
  TavernQuickReply,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptChunk,
  TavernThemeRecord,
  TavernUserProfile,
  TavernWorldInfoBook,
  TavernWorldInfoEntry,
  TavernWritingSceneType,
  TavernWritingSkill,
} from '@deepseek-ai/dsh-tavern-asset-library/types'

/** Schema version for `.tavern-scenario.json` scenario bundles. */
export const SCENARIO_BUNDLE_SCHEMA_VERSION = 1
/** Schema version for global library backup files. */
export const LIBRARY_BACKUP_SCHEMA_VERSION = 1

const SCENE_TYPES: readonly TavernWritingSceneType[] = [
  'dialogue',
  'combat',
  'mystery',
  'romance',
  'atmosphere',
  'crisis',
  'custom',
]

const BUILTIN_SKILL_IDS: ReadonlySet<string> = new Set([
  'builtin-dialogue',
  'builtin-combat',
  'builtin-mystery',
  'builtin-romance',
  'builtin-atmosphere',
  'builtin-crisis',
])

/** Portable card entry inside a scenario bundle. */
export interface TavernScenarioBundleCard {
  readonly name: string
  readonly data: TavernCardData
  readonly avatarBase64?: string | undefined
}

/** Portable preset entry inside a scenario bundle. */
export type TavernScenarioBundlePreset =
  Omit<TavernPreset, 'id' | 'createdAt' | 'updatedAt'> & { readonly id?: string | undefined }

/** Portable world-info book inside a scenario bundle. */
export type TavernScenarioBundleWorldBook = Omit<TavernWorldInfoBook, 'createdAt' | 'updatedAt'>

/** Portable regex rule inside a scenario bundle. */
export type TavernScenarioBundleRegexRule = Omit<TavernRegexRule, 'createdAt' | 'updatedAt'>

/** Portable writing skill inside a scenario bundle. */
export type TavernScenarioBundleWritingSkill = Omit<TavernWritingSkill, 'createdAt' | 'updatedAt'>

/** Portable story script inside a scenario bundle. */
export interface TavernScenarioBundleScript {
  readonly title: string
  readonly chunks: readonly TavernScriptChunk[]
  readonly cursorIndex: number
}

/** Portable `.tavern-scenario.json` payload for one scenario. */
export interface TavernScenarioBundle {
  readonly schemaVersion: 1
  readonly exportedAt: number
  readonly scenario: {
    readonly title: string
    readonly synopsis: string
  }
  readonly card?: TavernScenarioBundleCard | null
  readonly preset?: TavernScenarioBundlePreset | null
  readonly worldBooks: readonly TavernScenarioBundleWorldBook[]
  readonly regexRules: readonly TavernScenarioBundleRegexRule[]
  readonly writingSkills: readonly TavernScenarioBundleWritingSkill[]
  readonly script?: TavernScenarioBundleScript | null
}

/** Portable backup payload for all global library collections. */
export interface TavernLibraryBackup {
  readonly schemaVersion: 1
  readonly exportedAt: number
  readonly presets: readonly TavernPreset[]
  readonly worldBooks: readonly TavernWorldInfoBook[]
  readonly regexRules: readonly TavernRegexRule[]
  readonly themes: readonly TavernThemeRecord[]
  readonly quickReplies: readonly TavernQuickReply[]
  readonly writingSkills: readonly TavernWritingSkill[]
  readonly userProfile?: TavernUserProfile | null
}

/** Result of importing scenario bundle assets into a target workspace. */
export interface ScenarioBundleImportResult {
  readonly defaultCardId?: string
  readonly defaultPresetId?: string
  readonly worldInfoIds: string[]
  readonly regexIds: string[]
  readonly scriptId?: string
  readonly writingSkillIds: string[]
}

/** Result of importing a global library backup. */
export interface LibraryBackupImportResult {
  readonly presets: number
  readonly worldBooks: number
  readonly regexRules: number
  readonly themes: number
  readonly quickReplies: number
  readonly writingSkills: number
  readonly profileUpdated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`invalid ${label}: expected an object`)
  return value
}

function requireString(value: unknown, label: string, allowEmpty = true): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    throw new Error(`invalid ${label}: expected ${allowEmpty ? 'a string' : 'a non-empty string'}`)
  }
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`invalid ${label}: expected a boolean`)
  return value
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`invalid ${label}: expected a finite number`)
  }
  return value
}

function requireStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new Error(`invalid ${label}: expected an array of strings`)
  }
  return value
}

function requireNumberArray(value: unknown, label: string): readonly number[] {
  if (!Array.isArray(value) || !value.every((item): item is number => typeof item === 'number' && Number.isFinite(item))) {
    throw new Error(`invalid ${label}: expected an array of numbers`)
  }
  return value
}

function requireArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`invalid ${label}: expected an array`)
  return value as readonly unknown[]
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  return requireString(value, label)
}

function optionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined
  return requireNumber(value, label)
}

function freshId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 12)}`
}

function stripTimestamps<T extends object>(
  value: T,
): Omit<T, 'createdAt' | 'updatedAt'> {
  const record = { ...value } as Record<string, unknown>
  delete record['createdAt']
  delete record['updatedAt']
  return record as Omit<T, 'createdAt' | 'updatedAt'>
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function fromBase64(value: string, label: string): Uint8Array {
  const len = value.length
  if (len % 4 !== 0 || (len > 0 && !/^[A-Za-z0-9+/]+={0,2}$/u.test(value))) {
    throw new Error(`invalid ${label}: expected base64 characters`)
  }
  let padding = 0
  if (value.endsWith('==')) padding = 2
  else if (value.endsWith('=')) padding = 1
  if (padding === 1 && !/^[A-Za-z0-9+/]$/u.test(value.charAt(len - 2))) {
    throw new Error(`invalid ${label}: expected base64 characters`)
  }
  const decodedBytes = Math.floor(len / 4) * 3 - padding
  if (decodedBytes > MAX_CARD_AVATAR_BYTES) {
    throw new Error(`invalid ${label}: decoded size exceeds ${MAX_CARD_AVATAR_BYTES} bytes`)
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.byteLength > MAX_CARD_AVATAR_BYTES) {
    throw new Error(`invalid ${label}: decoded size exceeds ${MAX_CARD_AVATAR_BYTES} bytes`)
  }
  // Reject non-canonical encodings whose padding bits or trailing characters would
  // decode to bytes that do not round-trip back to the same base64 string.
  if (bytes.toString('base64') !== value) {
    throw new Error(`invalid ${label}: non-canonical base64 payload`)
  }
  return bytes
}

function validateWorldInfoEntry(raw: unknown, label: string): TavernWorldInfoEntry {
  const obj = requireObject(raw, label)
  const position = obj['position']
  if (typeof position !== 'string' && typeof position !== 'number') {
    throw new Error(`invalid ${label}.position: expected a string or number`)
  }
  const role = requireString(obj['role'], `${label}.role`)
  if (role !== 'system' && role !== 'user' && role !== 'assistant') {
    throw new Error(`invalid ${label}.role: expected system, user, or assistant`)
  }
  const selectiveLogic = requireNumber(obj['selectiveLogic'], `${label}.selectiveLogic`)
  if (![0, 1, 2, 3].includes(selectiveLogic)) {
    throw new Error(`invalid ${label}.selectiveLogic: expected 0, 1, 2, or 3`)
  }
  return {
    id: requireString(obj['id'], `${label}.id`),
    comment: requireString(obj['comment'], `${label}.comment`),
    keys: requireStringArray(obj['keys'], `${label}.keys`),
    secondaryKeys: requireStringArray(obj['secondaryKeys'], `${label}.secondaryKeys`),
    content: requireString(obj['content'], `${label}.content`),
    enabled: requireBoolean(obj['enabled'], `${label}.enabled`),
    constant: requireBoolean(obj['constant'], `${label}.constant`),
    selective: requireBoolean(obj['selective'], `${label}.selective`),
    selectiveLogic: selectiveLogic as TavernWorldInfoEntry['selectiveLogic'],
    order: requireNumber(obj['order'], `${label}.order`),
    depth: requireNumber(obj['depth'], `${label}.depth`),
    position: position as TavernWorldInfoEntry['position'],
    role,
    probability: requireNumber(obj['probability'], `${label}.probability`),
    ...(obj['sticky'] !== undefined ? { sticky: requireNumber(obj['sticky'], `${label}.sticky`) } : {}),
    ...(obj['cooldown'] !== undefined ? { cooldown: requireNumber(obj['cooldown'], `${label}.cooldown`) } : {}),
    ...(obj['delay'] !== undefined ? { delay: requireNumber(obj['delay'], `${label}.delay`) } : {}),
    ...(obj['scanDepth'] !== undefined ? { scanDepth: requireNumber(obj['scanDepth'], `${label}.scanDepth`) } : {}),
    ...(obj['preventRecursion'] !== undefined
      ? { preventRecursion: requireBoolean(obj['preventRecursion'], `${label}.preventRecursion`) }
      : {}),
    ...(obj['excludeRecursion'] !== undefined
      ? { excludeRecursion: requireBoolean(obj['excludeRecursion'], `${label}.excludeRecursion`) }
      : {}),
    ...(obj['caseSensitive'] !== undefined
      ? { caseSensitive: requireBoolean(obj['caseSensitive'], `${label}.caseSensitive`) }
      : {}),
    ...(obj['matchWholeWords'] !== undefined
      ? { matchWholeWords: requireBoolean(obj['matchWholeWords'], `${label}.matchWholeWords`) }
      : {}),
  }
}

function validateCardData(raw: unknown, label: string): TavernCardData {
  const obj = requireObject(raw, label)
  if (!isRecord(obj['extensions'])) {
    throw new Error(`invalid ${label}.extensions: expected an object`)
  }
  const book = obj['character_book']
  let characterBook: TavernCardData['character_book']
  if (book !== undefined && book !== null) {
    const bookObj = requireObject(book, `${label}.character_book`)
    characterBook = {
      ...(bookObj['name'] !== undefined ? { name: requireString(bookObj['name'], `${label}.character_book.name`) } : {}),
      entries: requireArray(bookObj['entries'], `${label}.character_book.entries`)
        .map((entry, idx) => validateWorldInfoEntry(entry, `${label}.character_book.entries[${idx}]`)),
    }
  }
  return {
    name: requireString(obj['name'], `${label}.name`),
    description: requireString(obj['description'], `${label}.description`),
    personality: requireString(obj['personality'], `${label}.personality`),
    scenario: requireString(obj['scenario'], `${label}.scenario`),
    first_mes: requireString(obj['first_mes'], `${label}.first_mes`),
    mes_example: requireString(obj['mes_example'], `${label}.mes_example`),
    creator_notes: requireString(obj['creator_notes'], `${label}.creator_notes`),
    system_prompt: requireString(obj['system_prompt'], `${label}.system_prompt`),
    post_history_instructions: requireString(obj['post_history_instructions'], `${label}.post_history_instructions`),
    alternate_greetings: requireStringArray(obj['alternate_greetings'], `${label}.alternate_greetings`),
    tags: requireStringArray(obj['tags'], `${label}.tags`),
    creator: requireString(obj['creator'], `${label}.creator`),
    character_version: requireString(obj['character_version'], `${label}.character_version`),
    ...(characterBook !== undefined ? { character_book: characterBook } : {}),
    extensions: obj['extensions'],
  }
}

function validatePresetPrompts(raw: unknown, label: string): readonly TavernPresetPromptItem[] {
  return requireArray(raw, label).map((item, idx) => {
    const prefix = `${label}[${idx}]`
    const obj = requireObject(item, prefix)
    const role = requireString(obj['role'], `${prefix}.role`)
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      throw new Error(`invalid ${prefix}.role: expected system, user, or assistant`)
    }
    return {
      identifier: requireString(obj['identifier'], `${prefix}.identifier`),
      name: requireString(obj['name'], `${prefix}.name`),
      role,
      content: requireString(obj['content'], `${prefix}.content`),
      enabled: requireBoolean(obj['enabled'], `${prefix}.enabled`),
      ...(obj['marker'] !== undefined ? { marker: requireBoolean(obj['marker'], `${prefix}.marker`) } : {}),
      ...(obj['injectionPosition'] !== undefined
        ? { injectionPosition: requireNumber(obj['injectionPosition'], `${prefix}.injectionPosition`) }
        : {}),
      ...(obj['injectionDepth'] !== undefined
        ? { injectionDepth: requireNumber(obj['injectionDepth'], `${prefix}.injectionDepth`) }
        : {}),
      ...(obj['injectionOrder'] !== undefined
        ? { injectionOrder: requireNumber(obj['injectionOrder'], `${prefix}.injectionOrder`) }
        : {}),
      ...(obj['forbidOverrides'] !== undefined
        ? { forbidOverrides: requireBoolean(obj['forbidOverrides'], `${prefix}.forbidOverrides`) }
        : {}),
    }
  })
}

function validateSampling(raw: unknown, label: string): TavernPresetSampling {
  const obj = requireObject(raw, label)
  const reasoningEffort = obj['reasoningEffort']
  const validEfforts: readonly TavernPresetSampling['reasoningEffort'][] = [
    'off', 'minimal', 'low', 'medium', 'high', 'xhigh',
  ]
  let effort: TavernPresetSampling['reasoningEffort'] | undefined
  if (reasoningEffort !== undefined && reasoningEffort !== null) {
    if (typeof reasoningEffort !== 'string'
      || !(validEfforts as readonly string[]).includes(reasoningEffort)) {
      throw new Error(`invalid ${label}.reasoningEffort: unsupported effort`)
    }
    effort = reasoningEffort as TavernPresetSampling['reasoningEffort']
  }
  return {
    ...(obj['temperature'] !== undefined ? { temperature: requireNumber(obj['temperature'], `${label}.temperature`) } : {}),
    ...(obj['topP'] !== undefined ? { topP: requireNumber(obj['topP'], `${label}.topP`) } : {}),
    ...(obj['maxTokens'] !== undefined ? { maxTokens: requireNumber(obj['maxTokens'], `${label}.maxTokens`) } : {}),
    ...(obj['presencePenalty'] !== undefined
      ? { presencePenalty: requireNumber(obj['presencePenalty'], `${label}.presencePenalty`) }
      : {}),
    ...(obj['frequencyPenalty'] !== undefined
      ? { frequencyPenalty: requireNumber(obj['frequencyPenalty'], `${label}.frequencyPenalty`) }
      : {}),
    ...(obj['stop'] !== undefined ? { stop: requireStringArray(obj['stop'], `${label}.stop`) } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  }
}

function validatePreset(raw: unknown, label: string, full: boolean): TavernPreset | TavernScenarioBundlePreset {
  const obj = requireObject(raw, label)
  const base = {
    ...(obj['id'] !== undefined ? { id: requireString(obj['id'], `${label}.id`) } : {}),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    name: requireString(obj['name'], `${label}.name`, false),
    ...(obj['isDefault'] !== undefined ? { isDefault: requireBoolean(obj['isDefault'], `${label}.isDefault`) } : {}),
    sampling: validateSampling(obj['sampling'], `${label}.sampling`),
    promptOrder: requireStringArray(obj['promptOrder'], `${label}.promptOrder`),
    prompts: validatePresetPrompts(obj['prompts'], `${label}.prompts`),
    ...(obj['wiDepth'] !== undefined ? { wiDepth: requireNumber(obj['wiDepth'], `${label}.wiDepth`) } : {}),
    ...(obj['wiScanDepth'] !== undefined ? { wiScanDepth: requireNumber(obj['wiScanDepth'], `${label}.wiScanDepth`) } : {}),
    ...(obj['wiRecursive'] !== undefined ? { wiRecursive: requireBoolean(obj['wiRecursive'], `${label}.wiRecursive`) } : {}),
    ...(obj['mergeSystemMessages'] !== undefined
      ? { mergeSystemMessages: requireBoolean(obj['mergeSystemMessages'], `${label}.mergeSystemMessages`) }
      : {}),
    ...(obj['storyOutputToolCall'] !== undefined
      ? { storyOutputToolCall: requireBoolean(obj['storyOutputToolCall'], `${label}.storyOutputToolCall`) }
      : {}),
  }
  if (full) {
    return {
      ...base,
      id: obj['id'] !== undefined ? requireString(obj['id'], `${label}.id`, false) : '',
      createdAt: requireNumber(obj['createdAt'], `${label}.createdAt`),
      updatedAt: requireNumber(obj['updatedAt'], `${label}.updatedAt`),
    }
  }
  return base
}

function validateWorldBook(
  raw: unknown,
  label: string,
  full: boolean,
): TavernWorldInfoBook | TavernScenarioBundleWorldBook {
  const obj = requireObject(raw, label)
  const base = {
    ...(obj['id'] !== undefined ? { id: requireString(obj['id'], `${label}.id`) } : {}),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    name: requireString(obj['name'], `${label}.name`, false),
    ...(obj['description'] !== undefined ? { description: requireString(obj['description'], `${label}.description`) } : {}),
    enabled: requireBoolean(obj['enabled'], `${label}.enabled`),
    entries: requireArray(obj['entries'], `${label}.entries`)
      .map((entry, idx) => validateWorldInfoEntry(entry, `${label}.entries[${idx}]`)),
  }
  if (full) {
    return {
      ...base,
      id: obj['id'] !== undefined ? requireString(obj['id'], `${label}.id`, false) : '',
      createdAt: requireNumber(obj['createdAt'], `${label}.createdAt`),
      updatedAt: requireNumber(obj['updatedAt'], `${label}.updatedAt`),
    }
  }
  return base as TavernScenarioBundleWorldBook
}

function validateRegexRule(raw: unknown, label: string, full: boolean): TavernRegexRule {
  const obj = requireObject(raw, label)
  const base = {
    ...(obj['id'] !== undefined ? { id: requireString(obj['id'], `${label}.id`) } : {}),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    scriptName: requireString(obj['scriptName'], `${label}.scriptName`, false),
    findRegex: requireString(obj['findRegex'], `${label}.findRegex`),
    replaceString: requireString(obj['replaceString'], `${label}.replaceString`),
    trimStrings: requireStringArray(obj['trimStrings'], `${label}.trimStrings`),
    placement: requireNumberArray(obj['placement'], `${label}.placement`),
    ...(obj['droppedPlacements'] !== undefined
      ? { droppedPlacements: requireNumberArray(obj['droppedPlacements'], `${label}.droppedPlacements`) }
      : {}),
    disabled: requireBoolean(obj['disabled'], `${label}.disabled`),
    markdownOnly: requireBoolean(obj['markdownOnly'], `${label}.markdownOnly`),
    promptOnly: requireBoolean(obj['promptOnly'], `${label}.promptOnly`),
    runOnEdit: requireBoolean(obj['runOnEdit'], `${label}.runOnEdit`),
    ...(obj['substituteRegex'] !== undefined
      ? { substituteRegex: requireNumber(obj['substituteRegex'], `${label}.substituteRegex`) as 0 | 1 | 2 }
      : {}),
    ...(obj['minDepth'] !== undefined ? { minDepth: optionalNumber(obj['minDepth'], `${label}.minDepth`) ?? null } : {}),
    ...(obj['maxDepth'] !== undefined ? { maxDepth: optionalNumber(obj['maxDepth'], `${label}.maxDepth`) ?? null } : {}),
    ...(obj['cardId'] !== undefined ? { cardId: optionalString(obj['cardId'], `${label}.cardId`) } : {}),
  }
  if (full) {
    return {
      ...base,
      id: obj['id'] !== undefined ? requireString(obj['id'], `${label}.id`, false) : '',
    }
  }
  return base as TavernScenarioBundleRegexRule
}

function validateSceneType(raw: unknown, label: string): TavernWritingSceneType {
  const value = requireString(raw, label, false)
  if (!(SCENE_TYPES as readonly string[]).includes(value)) {
    throw new Error(`invalid ${label}: unsupported scene type ${value}`)
  }
  return value as TavernWritingSceneType
}

function validateWritingSkill(
  raw: unknown,
  label: string,
  full: boolean,
): TavernWritingSkill | TavernScenarioBundleWritingSkill {
  const obj = requireObject(raw, label)
  const base = {
    ...(obj['id'] !== undefined ? { id: requireString(obj['id'], `${label}.id`) } : {}),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    name: requireString(obj['name'], `${label}.name`, false),
    sceneType: validateSceneType(obj['sceneType'], `${label}.sceneType`),
    description: requireString(obj['description'], `${label}.description`),
    triggers: requireStringArray(obj['triggers'], `${label}.triggers`),
    instructions: requireString(obj['instructions'], `${label}.instructions`),
    priority: requireNumber(obj['priority'], `${label}.priority`),
    enabled: requireBoolean(obj['enabled'], `${label}.enabled`),
    ...(obj['scenarioId'] !== undefined ? { scenarioId: optionalString(obj['scenarioId'], `${label}.scenarioId`) } : {}),
    ...(obj['isBuiltin'] !== undefined ? { isBuiltin: requireBoolean(obj['isBuiltin'], `${label}.isBuiltin`) } : {}),
  }
  if (full) {
    return {
      ...base,
      id: obj['id'] !== undefined ? requireString(obj['id'], `${label}.id`, false) : '',
      createdAt: requireNumber(obj['createdAt'], `${label}.createdAt`),
      updatedAt: requireNumber(obj['updatedAt'], `${label}.updatedAt`),
    }
  }
  return base as TavernScenarioBundleWritingSkill
}

function validateScriptChunks(raw: unknown, label: string): readonly TavernScriptChunk[] {
  return requireArray(raw, label).map((item, idx) => {
    const prefix = `${label}[${idx}]`
    const obj = requireObject(item, prefix)
    return {
      index: requireNumber(obj['index'], `${prefix}.index`),
      title: requireString(obj['title'], `${prefix}.title`),
      text: requireString(obj['text'], `${prefix}.text`),
    }
  })
}

function validateTheme(raw: unknown, label: string): TavernThemeRecord {
  const obj = requireObject(raw, label)
  const mode = requireString(obj['mode'], `${label}.mode`)
  if (mode !== 'dark' && mode !== 'light') {
    throw new Error(`invalid ${label}.mode: expected dark or light`)
  }
  const variables = requireObject(obj['variables'], `${label}.variables`)
  for (const [key, val] of Object.entries(variables)) {
    requireString(val, `${label}.variables[${key}]`)
  }
  return {
    id: requireString(obj['id'], `${label}.id`, false),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    name: requireString(obj['name'], `${label}.name`, false),
    ...(obj['active'] !== undefined ? { active: requireBoolean(obj['active'], `${label}.active`) } : {}),
    mode,
    variables: variables as Readonly<Record<string, string>>,
    ...(obj['customCss'] !== undefined ? { customCss: requireString(obj['customCss'], `${label}.customCss`) } : {}),
    updatedAt: requireNumber(obj['updatedAt'], `${label}.updatedAt`),
  }
}

function validateQuickReply(raw: unknown, label: string): TavernQuickReply {
  const obj = requireObject(raw, label)
  return {
    id: requireString(obj['id'], `${label}.id`, false),
    ...(obj['sourceId'] !== undefined ? { sourceId: requireString(obj['sourceId'], `${label}.sourceId`) } : {}),
    label: requireString(obj['label'], `${label}.label`, false),
    message: requireString(obj['message'], `${label}.message`),
    ...(obj['executeOnClick'] !== undefined
      ? { executeOnClick: requireBoolean(obj['executeOnClick'], `${label}.executeOnClick`) }
      : {}),
    ...(obj['icon'] !== undefined ? { icon: requireString(obj['icon'], `${label}.icon`) } : {}),
    order: requireNumber(obj['order'], `${label}.order`),
  }
}

function validateProfileAnswers(raw: unknown, label: string): TavernUserProfile['rawAnswers'] {
  return requireArray(raw, label).map((item, idx) => {
    const prefix = `${label}[${idx}]`
    const obj = requireObject(item, prefix)
    return {
      id: requireString(obj['id'], `${prefix}.id`),
      topic: requireString(obj['topic'], `${prefix}.topic`),
      question: requireString(obj['question'], `${prefix}.question`),
      answer: requireString(obj['answer'], `${prefix}.answer`),
      createdAt: requireNumber(obj['createdAt'], `${prefix}.createdAt`),
    }
  })
}

function validateUserProfile(raw: unknown, label: string): TavernUserProfile {
  const obj = requireObject(raw, label)
  return {
    rawAnswers: validateProfileAnswers(obj['rawAnswers'], `${label}.rawAnswers`),
    draftText: requireString(obj['draftText'], `${label}.draftText`),
    confirmedText: requireString(obj['confirmedText'], `${label}.confirmedText`),
    defaultEnabledNewGames: requireBoolean(obj['defaultEnabledNewGames'], `${label}.defaultEnabledNewGames`),
    version: requireNumber(obj['version'], `${label}.version`),
    updatedAt: requireNumber(obj['updatedAt'], `${label}.updatedAt`),
  }
}

/**
 * Build a portable `.tavern-scenario.json` payload from the assets linked to `scenario`.
 *
 * Avatar bytes are included by default when they fit within `MAX_CARD_AVATAR_BYTES`;
 * an oversized avatar is skipped rather than failing the export.
 * @param assetStore - Store holding the scenario's assets.
 * @param scenario - Scenario profile whose links are followed.
 * @param options - Set `includeAvatar: false` to omit avatar bytes.
 * @returns A validated scenario bundle ready for JSON serialization.
 */
export async function buildScenarioBundle(
  assetStore: TavernAssetStore,
  scenario: TavernScenarioProfile,
  options?: { readonly includeAvatar?: boolean | undefined },
): Promise<TavernScenarioBundle> {
  const [cardRecord, presets, worldBooks, skills, scripts] = await Promise.all([
    scenario.defaultCardId !== undefined ? assetStore.getCard(scenario.defaultCardId) : Promise.resolve(null),
    scenario.defaultPresetId !== undefined
      ? assetStore.getPreset(scenario.defaultPresetId).then(p => [p])
      : Promise.resolve([] as TavernPreset[]),
    scenario.worldInfoIds.length > 0 ? assetStore.listWorldBooks() : Promise.resolve([] as TavernWorldInfoBook[]),
    assetStore.listWritingSkills(),
    scenario.scriptId !== undefined ? assetStore.listScripts() : Promise.resolve([]),
  ])
  const regexRules: readonly TavernRegexRule[] = scenario.regexIds.length > 0
    ? await assetStore.listRegexRules(cardRecord?.cardId, scenario.regexIds)
    : []
  const worldIdSet = new Set(scenario.worldInfoIds)
  const regexIdSet = new Set(scenario.regexIds)
  const stripSource = <T extends { readonly sourceId?: string | undefined }>(value: T): Omit<T, 'sourceId'> => {
    const { sourceId: _sourceId, ...rest } = value
    return rest
  }
  const selectedWorlds = worldBooks
    .filter(book => worldIdSet.has(book.id) || worldIdSet.has(book.sourceId ?? ''))
    .map(book => stripSource(stripTimestamps(book)))
  const selectedRegex = regexRules
    .filter(rule => regexIdSet.has(rule.id) || regexIdSet.has(rule.sourceId ?? ''))
    .map(rule => stripSource(stripTimestamps(rule)))
  const selectedSkills = skills
    .filter(skill => skill.scenarioId === scenario.workspaceId)
    .map(skill => stripSource(stripTimestamps(skill)))
  const script = scripts.find(s => s.id === scenario.scriptId || s.sourceId === scenario.scriptId)
  let avatarBase64: string | undefined
  if (cardRecord !== null && options?.includeAvatar !== false) {
    const avatar = await assetStore.getCardAvatar(cardRecord.cardId)
    if (avatar !== null && avatar.byteLength <= MAX_CARD_AVATAR_BYTES) {
      avatarBase64 = toBase64(avatar)
    }
  }
  return {
    schemaVersion: SCENARIO_BUNDLE_SCHEMA_VERSION,
    exportedAt: Date.now(),
    scenario: {
      title: scenario.title,
      synopsis: scenario.synopsis,
    },
    ...(cardRecord !== null ? {
      card: {
        name: cardRecord.name,
        data: cardRecord.data,
        ...(avatarBase64 !== undefined ? { avatarBase64 } : {}),
      },
    } : {}),
    ...(presets[0] !== undefined ? {
      preset: stripTimestamps(presets[0]),
    } : {}),
    worldBooks: selectedWorlds,
    regexRules: selectedRegex,
    writingSkills: selectedSkills,
    ...(script !== undefined ? {
      script: {
        title: script.title,
        chunks: script.chunks,
        cursorIndex: script.cursorIndex,
      },
    } : {}),
  }
}

/**
 * Validate and normalize a parsed `.tavern-scenario.json` payload.
 * @param raw - Decoded JSON value.
 * @returns The validated bundle.
 * @throws When any required field is missing or malformed.
 */
export function validateScenarioBundle(raw: unknown): TavernScenarioBundle {
  const obj = requireObject(raw, 'scenario bundle')
  if (obj['schemaVersion'] !== SCENARIO_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`invalid scenario bundle schemaVersion: expected ${SCENARIO_BUNDLE_SCHEMA_VERSION}`)
  }
  const exportedAt = requireNumber(obj['exportedAt'], 'scenario bundle exportedAt')
  const scenarioObj = requireObject(obj['scenario'], 'scenario bundle scenario')
  const title = requireString(scenarioObj['title'], 'scenario.title', false)
  const synopsis = requireString(scenarioObj['synopsis'], 'scenario.synopsis')

  let card: TavernScenarioBundleCard | null = null
  if (obj['card'] !== undefined && obj['card'] !== null) {
    const cardObj = requireObject(obj['card'], 'card')
    const avatarRaw = optionalString(cardObj['avatarBase64'], 'card.avatarBase64')
    card = {
      name: requireString(cardObj['name'], 'card.name', false),
      data: validateCardData(cardObj['data'], 'card.data'),
      ...(avatarRaw !== undefined ? { avatarBase64: avatarRaw } : {}),
    }
    if (avatarRaw !== undefined) fromBase64(avatarRaw, 'card.avatarBase64')
  }

  let preset: TavernScenarioBundlePreset | null = null
  if (obj['preset'] !== undefined && obj['preset'] !== null) {
    preset = validatePreset(obj['preset'], 'preset', false)
  }

  let script: TavernScenarioBundleScript | null = null
  if (obj['script'] !== undefined && obj['script'] !== null) {
    const scriptObj = requireObject(obj['script'], 'script')
    script = {
      title: requireString(scriptObj['title'], 'script.title', false),
      chunks: validateScriptChunks(scriptObj['chunks'], 'script.chunks'),
      cursorIndex: requireNumber(scriptObj['cursorIndex'], 'script.cursorIndex'),
    }
  }

  return {
    schemaVersion: SCENARIO_BUNDLE_SCHEMA_VERSION,
    exportedAt,
    scenario: { title, synopsis },
    ...(card !== null ? { card } : {}),
    ...(preset !== null ? { preset } : {}),
    worldBooks: requireArray(obj['worldBooks'], 'worldBooks')
      .map((item, idx) => validateWorldBook(item, `worldBooks[${idx}]`, false)),
    regexRules: requireArray(obj['regexRules'], 'regexRules')
      .map((item, idx) => validateRegexRule(item, `regexRules[${idx}]`, false)),
    writingSkills: requireArray(obj['writingSkills'], 'writingSkills')
      .map((item, idx) => validateWritingSkill(item, `writingSkills[${idx}]`, false)),
    ...(script !== null ? { script } : {}),
  }
}

/**
 * Import every asset in a validated scenario bundle into `assetStore` under fresh
 * ids, returning the ids needed to link a newly created scenario profile.
 * @param assetStore - Destination store.
 * @param bundle - Validated scenario bundle.
 * @param targetWorkspaceId - Workspace id used to scope imported writing skills.
 * @returns Newly created asset ids grouped by category.
 */
export async function importScenarioBundleAssets(
  assetStore: TavernAssetStore,
  bundle: TavernScenarioBundle,
  targetWorkspaceId: string,
): Promise<ScenarioBundleImportResult> {
  const validated = validateScenarioBundle(bundle)
  let defaultCardId: string | undefined
  let defaultPresetId: string | undefined
  let scriptId: string | undefined
  const worldInfoIds: string[] = []
  const regexIds: string[] = []
  const writingSkillIds: string[] = []
  let importedCardId: string | undefined
  if (validated.card !== undefined && validated.card !== null) {
    const cardBuffer = Buffer.from(
      JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: validated.card.data }),
      'utf8',
    )
    const imported = await assetStore.importCardBuffer(cardBuffer, `${validated.card.name}.json`)
    importedCardId = imported.cardId
    defaultCardId = importedCardId
    if (validated.card.avatarBase64 !== undefined) {
      const bytes = fromBase64(validated.card.avatarBase64, 'card.avatarBase64')
      await assetStore.setCardAvatar(imported.cardId, bytes)
    }
  }

  if (validated.preset !== undefined && validated.preset !== null) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...presetFields } = validated.preset
    const saved = await assetStore.upsertPreset({
      ...presetFields,
      id: freshId('preset'),
      isDefault: false,
    })
    defaultPresetId = saved.id
  }

  for (const book of validated.worldBooks) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = book
    const saved = await assetStore.upsertWorldBook({
      ...fields,
      id: freshId('wi'),
    })
    worldInfoIds.push(saved.id)
  }

  for (const rule of validated.regexRules) {
    const { id: _unusedId, sourceId: _unusedSourceId, cardId: _unusedCardId, ...fields } = rule
    const boundCardId = rule.cardId !== undefined && importedCardId !== undefined
      ? importedCardId
      : undefined
    const saved = await assetStore.upsertRegexRule({
      ...fields,
      id: freshId('rx'),
      ...(boundCardId !== undefined ? { cardId: boundCardId } : {}),
    })
    regexIds.push(saved.id)
  }

  for (const skill of validated.writingSkills) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = skill
    const saved = await assetStore.upsertWritingSkill({
      ...fields,
      id: freshId('skill'),
      scenarioId: targetWorkspaceId,
      isBuiltin: false,
    })
    writingSkillIds.push(saved.id)
  }

  if (validated.script !== null && validated.script !== undefined) {
    const rawText = validated.script.chunks.map(chunk => chunk.text).join('\n\n')
    const imported = await assetStore.importScript({
      id: freshId('script'),
      title: validated.script.title,
      rawText,
      ...(importedCardId !== undefined ? { boundCardId: importedCardId } : {}),
    })
    const updated = await assetStore.updateScript(imported.id, {
      chunks: validated.script.chunks,
      cursorIndex: validated.script.cursorIndex,
      title: validated.script.title,
    })
    scriptId = updated?.id ?? imported.id
  }

  return {
    ...(defaultCardId !== undefined ? { defaultCardId } : {}),
    ...(defaultPresetId !== undefined ? { defaultPresetId } : {}),
    worldInfoIds,
    regexIds,
    ...(scriptId !== undefined ? { scriptId } : {}),
    writingSkillIds,
  }
}

/**
 * Export all global library collections and the user profile into a backup payload.
 * @param assetStore - Store to read.
 * @returns A validated library backup ready for JSON serialization.
 */
export async function exportLibraryBackup(assetStore: TavernAssetStore): Promise<TavernLibraryBackup> {
  const [presets, worldBooks, regexRules, themes, quickReplies, writingSkills, userProfile] = await Promise.all([
    assetStore.listPresets(),
    assetStore.listWorldBooks(),
    assetStore.listRegexRules(undefined, []),
    assetStore.listThemes(),
    assetStore.listQuickReplies(),
    assetStore.listWritingSkills(),
    assetStore.getUserProfile(),
  ])
  return {
    schemaVersion: LIBRARY_BACKUP_SCHEMA_VERSION,
    exportedAt: Date.now(),
    presets,
    worldBooks,
    regexRules,
    themes,
    quickReplies,
    writingSkills,
    userProfile,
  }
}

/**
 * Merge a validated global library backup into `assetStore` without deleting
 * existing assets or overwriting unrelated records.
 * @param assetStore - Destination store.
 * @param raw - Decoded backup JSON value.
 * @returns Counts of imported entries per category.
 * @throws When the backup schema or any entry is invalid.
 */
export async function importLibraryBackup(
  assetStore: TavernAssetStore,
  raw: unknown,
): Promise<LibraryBackupImportResult> {
  const obj = requireObject(raw, 'library backup')
  if (obj['schemaVersion'] !== LIBRARY_BACKUP_SCHEMA_VERSION) {
    throw new Error(`invalid library backup schemaVersion: expected ${LIBRARY_BACKUP_SCHEMA_VERSION}`)
  }
  requireNumber(obj['exportedAt'], 'library backup exportedAt')
  const presets = requireArray(obj['presets'], 'presets')
    .map((item, idx) => validatePreset(item, `presets[${idx}]`, true) as TavernPreset)
  const worldBooks = requireArray(obj['worldBooks'], 'worldBooks')
    .map((item, idx) => validateWorldBook(item, `worldBooks[${idx}]`, true) as TavernWorldInfoBook)
  const regexRules = requireArray(obj['regexRules'], 'regexRules')
    .map((item, idx) => validateRegexRule(item, `regexRules[${idx}]`, true))
  const themes = requireArray(obj['themes'], 'themes')
    .map((item, idx) => validateTheme(item, `themes[${idx}]`))
  const quickReplies = requireArray(obj['quickReplies'], 'quickReplies')
    .map((item, idx) => validateQuickReply(item, `quickReplies[${idx}]`))
  const writingSkills = requireArray(obj['writingSkills'], 'writingSkills')
    .map((item, idx) => validateWritingSkill(item, `writingSkills[${idx}]`, true) as TavernWritingSkill)
  const profileRaw = obj['userProfile']
  const profile = profileRaw !== undefined && profileRaw !== null
    ? validateUserProfile(profileRaw, 'userProfile')
    : null

  for (const preset of presets) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = preset
    await assetStore.upsertPreset({
      ...fields,
      id: freshId('preset'),
      isDefault: false,
    })
  }
  for (const book of worldBooks) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = book
    await assetStore.upsertWorldBook({
      ...fields,
      id: freshId('wi'),
    })
  }
  for (const rule of regexRules) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = rule
    await assetStore.upsertRegexRule({
      ...fields,
      id: freshId('rx'),
    })
  }
  for (const theme of themes) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = theme
    await assetStore.upsertTheme({
      ...fields,
      id: freshId('theme'),
      active: false,
    })
  }
  for (const qr of quickReplies) {
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = qr
    await assetStore.upsertQuickReply({
      ...fields,
      id: freshId('qr'),
    })
  }
  for (const skill of writingSkills) {
    // Builtins stay owned by the engine unless the backup carries a customized
    // (non-builtin) copy under the same well-known id.
    if (skill.isBuiltin === true && BUILTIN_SKILL_IDS.has(skill.id)) continue
    const { id: _unusedId, sourceId: _unusedSourceId, ...fields } = skill
    await assetStore.upsertWritingSkill({
      ...fields,
      id: freshId('skill'),
      isBuiltin: false,
    })
  }
  if (profile !== null) {
    await assetStore.updateUserProfile({
      rawAnswers: profile.rawAnswers,
      draftText: profile.draftText,
      confirmedText: profile.confirmedText,
      defaultEnabledNewGames: profile.defaultEnabledNewGames,
      ...(profile.version > 0 ? { confirm: true } : {}),
    })
  }

  return {
    presets: presets.length,
    worldBooks: worldBooks.length,
    regexRules: regexRules.length,
    themes: themes.length,
    quickReplies: quickReplies.length,
    writingSkills: writingSkills.filter(skill => !(skill.isBuiltin === true && BUILTIN_SKILL_IDS.has(skill.id))).length,
    profileUpdated: profile !== null,
  }
}
